// Runs checkouts in Miniflare against main ("before": its DurableMachine on Lifecycle jobs, its
// Payment) and this branch ("after": the machine on durability, durable Payment invokes):
// counts provider calls when the Payment restarts mid-charge, and rows written and alarm
// writes per checkout. Run: pnpm --filter @durable-machines/example-checkout probe:durability
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";

type Mode = "before" | "after";
type ProviderCall = { call: string; payment: string; card?: string; tries?: number; idempotencyKey: string | null; id?: string; error?: string };
type View = { root: { value: unknown; context: Record<string, unknown> }; outbox: unknown[]; journal: Array<{ kind: string; actor: string; event: { type: string }; to: unknown }> };
type Metrics = { rowsWritten: number; sqlRows: number; kvWrites: number; setAlarm: number; deleteAlarm: number; statements: Record<string, { calls: number; rowsWritten: number }>; jobs: Array<{ id: string; fn: string }>; calls: unknown[] };

const PROVIDER_MS = 1_200;
const TIMEOUT = "provider_timeout";
const ADDRESS = { street: "1 Main St", postcode: "94107" };

/** The commit whose DurableMachine "before" runs. */
const BASELINE = process.env.PROBE_BASELINE ?? "origin/main";

const here = fileURLToPath(new URL(".", import.meta.url));
const root = join(here, "../../..");
const work = await mkdtemp(join(tmpdir(), "durability-probe-"));
const baseline = join(work, "baseline");
await mkdir(baseline);
execFileSync("sh", ["-c", `git archive ${BASELINE} packages/durable-machines/src | tar -x -C ${baseline}`], { cwd: root });

async function bundle(mode: Mode) {
  const outfile = join(work, `${mode}.js`);
  await build({
    entryPoints: [join(here, "durability-probe/worker.ts")],
    outfile,
    bundle: true,
    format: "esm",
    platform: "neutral",
    target: "es2023",
    conditions: ["workerd", "worker", "browser"],
    mainFields: ["module", "main"],
    external: ["cloudflare:*", "node:*"],
    logLevel: "warning",
    ...(mode === "before" && {
      alias: { "durable-machines": join(baseline, "packages/durable-machines/src/index.ts") },
      nodePaths: [join(root, "packages/durable-machines/node_modules")],
    }),
  });
  // Inline: this Miniflare fails to start from `scriptPath`.
  return readFile(outfile, "utf8");
}
const code = { before: await bundle("before"), after: await bundle("after") };

/** The pretend provider, outside the objects so its count survives their restarts. Dedupes by idempotency key, as Stripe does. */
class Provider {
  calls: ProviderCall[] = [];
  #charges = new Map<string, string>();
  /** Called on a charge request before it answers; return a promise to hold the answer. */
  onCharge: ((call: ProviderCall) => Promise<void> | void) | undefined;

  async handle(request: Request): Promise<Response> {
    const call = { call: new URL(request.url).pathname.slice(1), ...((await request.json()) as Omit<ProviderCall, "call">) };
    this.calls.push(call);
    if (call.call === "charge") await this.onCharge?.(call);
    await new Promise((resolve) => setTimeout(resolve, PROVIDER_MS));
    if (call.card === "0002") return this.#answer(call, { error: "Card declined by the bank" });
    if (call.card === "0119" && call.tries === 0) return this.#answer(call, { error: `${TIMEOUT}: no answer in time` });
    const known = call.idempotencyKey ? this.#charges.get(call.idempotencyKey) : undefined;
    const id = known ?? `${call.call === "charge" ? "ch" : "re"}_${crypto.randomUUID().slice(0, 8)}`;
    if (call.idempotencyKey) this.#charges.set(call.idempotencyKey, id);
    return this.#answer(call, { id });
  }

  #answer(call: ProviderCall, body: { id?: string; error?: string }) {
    Object.assign(call, body);
    return Response.json(body, { status: body.error ? 402 : 200 });
  }

  /** Charges the provider made: one per idempotency key, one per call without a key. */
  charges(payment: string) {
    const made = this.calls.filter((c) => c.call === "charge" && c.payment === payment && c.id);
    return new Set(made.map((c) => c.id)).size;
  }
}

function start(mode: Mode, persist: string, provider: Provider) {
  return new Miniflare({
    ...convertV4MiniflareOptions({
    modules: true,
    script: code[mode],
    compatibilityDate: "2026-11-01",
    compatibilityFlags: ["nodejs_compat"],
    durableObjects: {
      Order: { className: "Order", useSQLite: true },
      Payment: { className: mode === "after" ? "Payment" : "LegacyPayment", useSQLite: true },
    },
    serviceBindings: { PROVIDER: (request: Request) => provider.handle(request) },
  }),
    // Don't fetch request.cf data from the network.
    cf: false,
    resourcePersistencePath: persist,
  });
}

class Client {
  mf: Miniflare;
  constructor(mf: Miniflare) {
    this.mf = mf;
  }
  async get<T>(path: string): Promise<T> {
    const response = await this.mf.dispatchFetch(`http://probe${path}`);
    return (await response.json()) as T;
  }
  async send(order: string, event: unknown) {
    const response = await this.mf.dispatchFetch(`http://probe/send/order/${order}`, { method: "POST", body: JSON.stringify(event) });
    const result = (await response.json()) as { ok: boolean; error?: string };
    assert.ok(result.ok, `${JSON.stringify(event)}: ${result.error}`);
  }
  view = (kind: "order" | "payment", name: string) => this.get<View>(`/view/${kind}/${name}`);
  metrics = (kind: "order" | "payment", name: string) => this.get<Metrics>(`/metrics/${kind}/${name}`);

  async checkout(order: string, card: string) {
    await this.send(order, { type: "ADD_ITEM", item: { sku: "mug", name: "Mug", price: 12 } });
    await this.send(order, { type: "CHECKOUT" });
    await this.send(order, { type: "SUBMIT", address: ADDRESS, card });
  }

  /** Wait for the Order to reach `state` and both outboxes to empty. */
  async settle(order: string, state: string, timeoutMs = 45_000) {
    const until = Date.now() + timeoutMs;
    for (;;) {
      const [o, p] = await Promise.all([this.view("order", order), this.view("payment", order).catch(() => undefined)]);
      if (o.root.value === state && !o.outbox.length && p && !p.outbox.length) return { order: o, payment: p };
      if (Date.now() > until) {
        const detail = { order: o.root.value, orderOutbox: o.outbox, payment: p?.root.value, paymentOutbox: p?.outbox, journal: p && pathOf(p), metrics: await this.metrics("payment", order) };
        throw new Error(`Order ${order} is ${JSON.stringify(o.root.value)}, not ${state}: ${JSON.stringify(detail, null, 2)}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
}

/** The Payment's own transitions, in order: what the statechart did. */
const pathOf = (view: View) => view.journal.filter((e) => e.kind === "transition" && e.actor === "payment").map((e) => `${e.event.type}→${JSON.stringify(e.to)}`);

async function happy(mode: Mode, card: string, state: string) {
  const persist = await mkdtemp(join(work, `${mode}-${card}-`));
  const provider = new Provider();
  const mf = start(mode, persist, provider);
  try {
    const client = new Client(mf);
    const order = `${mode}-${card}`;
    await client.checkout(order, card);
    const { payment } = await client.settle(order, state);
    // Let the last job and durability's alarm cancel land.
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    return {
      path: pathOf(payment),
      providerCalls: provider.calls.length,
      order: await client.metrics("order", order),
      payment: await client.metrics("payment", order),
    };
  } finally {
    await mf.dispose();
  }
}

/** Kill the runtime while the provider holds the first charge, start it again on the same storage. */
async function restart(mode: Mode) {
  const persist = await mkdtemp(join(work, `${mode}-restart-`));
  const provider = new Provider();
  const order = `${mode}-restart`;
  let midCharge = () => {};
  const reached = new Promise<void>((resolve) => (midCharge = resolve));
  let release = () => {};
  const killed = new Promise<void>((resolve) => (release = resolve));
  provider.onCharge = () => {
    if (provider.calls.filter((c) => c.call === "charge").length > 1) return;
    midCharge();
    // The provider still makes this charge, but its answer never reaches the object: the runtime is gone by then.
    return killed;
  };
  const first = start(mode, persist, provider);
  await new Client(first).checkout(order, "4242");
  await reached;
  await first.dispose();
  release();

  const startedAt = Date.now();
  const second = start(mode, persist, provider);
  try {
    const client = new Client(second);
    const { order: o, payment: p } = await client.settle(order, "confirmed", 60_000);
    const charges = provider.calls.filter((c) => c.call === "charge");
    return {
      providerCalls: charges.length,
      idempotencyKeys: [...new Set(charges.map((c) => c.idempotencyKey))],
      chargesMade: provider.charges(order),
      chargeIds: charges.map((c) => c.id ?? c.error ?? null),
      paymentChargeId: p.root.context.chargeId,
      orderChargeId: (o.root.context as { chargeId?: string }).chargeId,
      recoveredInMs: Date.now() - startedAt,
    };
  } finally {
    await second.dispose();
  }
}

type Run = {
  charged: Awaited<ReturnType<typeof happy>>;
  flaky: Awaited<ReturnType<typeof happy>>;
  declined: Awaited<ReturnType<typeof happy>>;
  restarted: Awaited<ReturnType<typeof restart>>;
};
const results: Partial<Record<Mode, Run>> = {};
try {
  for (const mode of ["before", "after"] as const) {
    const charged = await happy(mode, "4242", "confirmed");
    const flaky = await happy(mode, "0119", "confirmed");
    const declined = await happy(mode, "0002", "declined");
    const restarted = await restart(mode);
    results[mode] = { charged, flaky, declined, restarted };
    console.log(`\n## ${mode}\n`, JSON.stringify(results[mode], null, 2));
  }
  const { before, after } = results as Record<Mode, Run>;

  // The statechart does the same thing.
  assert.deepEqual(after.charged.path, before.charged.path, "4242 path");
  assert.deepEqual(after.flaky.path, before.flaky.path, "0119 path");
  assert.deepEqual(after.declined.path, before.declined.path, "0002 path");
  // Restarted mid-charge: one charge at the provider, under one key, and the machines agree on it.
  assert.equal(after.restarted.chargesMade, 1, "after: charges made");
  assert.equal(after.restarted.idempotencyKeys.length, 1, "after: one idempotency key");
  assert.ok(after.restarted.idempotencyKeys[0], "after: the call carries a key");
  assert.equal(after.restarted.paymentChargeId, after.restarted.orderChargeId, "after: Order and Payment agree");
  // durability owns the alarm: no Lifecycle job, on either object.
  for (const run of [after.charged, after.flaky, after.declined]) {
    assert.deepEqual(run.payment.jobs, [], "after: no Payment jobs");
    assert.deepEqual(run.order.jobs, [], "after: no Order jobs");
  }

  const row = (label: string, pick: (r: Run) => number) => `| ${label} | ${pick(before)} | ${pick(after)} |`;
  console.log(
    [
      "\n| Per checkout (card 4242) | before | after |",
      "| --- | --- | --- |",
      row("Payment rows written (SQL + KV)", (r) => r.charged.payment.rowsWritten),
      row("Payment alarm writes (set + delete)", (r) => r.charged.payment.setAlarm + r.charged.payment.deleteAlarm),
      row("Order rows written", (r) => r.charged.order.rowsWritten),
      row("Order alarm writes", (r) => r.charged.order.setAlarm + r.charged.order.deleteAlarm),
      row("Payment rows written, card 0119", (r) => r.flaky.payment.rowsWritten),
      row("Payment alarm writes, card 0119", (r) => r.flaky.payment.setAlarm + r.flaky.payment.deleteAlarm),
      row("Restart mid-charge: provider calls", (r) => r.restarted.providerCalls),
      row("Restart mid-charge: charges made", (r) => r.restarted.chargesMade),
    ].join("\n"),
  );
  console.log("\n✓ durability probe passed");
} finally {
  await rm(work, { recursive: true, force: true });
}

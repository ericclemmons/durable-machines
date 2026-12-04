// Runs checkouts in Miniflare, with the payment provider outside the runtime so its count
// survives a kill. Counts rows written and alarm writes per checkout (durability writes its
// alarm inside storage.transaction(), so those are metered too), and checks that killing the
// runtime mid-charge still makes one charge under one idempotency key.
// Run: pnpm --filter @durable-machines/example-checkout probe:durability
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";

type ProviderCall = { call: string; card?: string; idempotencyKey: string; id?: string; error?: string };
type View = { root: { value: unknown; context: Record<string, unknown> }; outbox: unknown[]; journal: Array<{ kind: string; actor: string; event: { type: string }; to: unknown }> };
type Metrics = { rowsWritten: number; sqlRows: number; kvWrites: number; setAlarm: number; deleteAlarm: number; statements: Record<string, { calls: number; rowsWritten: number }>; jobs: Array<{ id: string; fn: string }>; calls: unknown[] };

const PROVIDER_MS = 1_200;
const ADDRESS = { street: "1 Main St", postcode: "94107" };

const here = fileURLToPath(new URL(".", import.meta.url));
const work = await mkdtemp(join(tmpdir(), "durability-probe-"));

async function bundle() {
  const outfile = join(work, "worker.js");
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
  });
  // Inline: this Miniflare fails to start from `scriptPath`.
  return readFile(outfile, "utf8");
}
const code = await bundle();

/** The pretend provider, outside the objects so its count survives their restarts. Dedupes by idempotency key, as Stripe does. */
class Provider {
  calls: ProviderCall[] = [];
  #charges = new Map<string, string>();
  /** Called on a charge request before it answers; return a promise to hold the answer. */
  onCharge: ((call: ProviderCall) => Promise<void> | void) | undefined;

  async handle(request: Request): Promise<Response> {
    const call: ProviderCall = { call: new URL(request.url).pathname.slice(1), ...((await request.json()) as Omit<ProviderCall, "call">) };
    this.calls.push(call);
    if (call.call === "charge") await this.onCharge?.(call);
    await new Promise((resolve) => setTimeout(resolve, PROVIDER_MS));
    if (call.card === "0002") return this.#answer(call, { name: "CardDeclined", error: "Card declined by the bank" });
    const known = this.#charges.get(call.idempotencyKey);
    const id = known ?? `${call.call === "charge" ? "ch" : "re"}_${crypto.randomUUID().slice(0, 8)}`;
    this.#charges.set(call.idempotencyKey, id);
    // The flaky card is charged, but the answer to the first call is lost.
    if (call.card === "0119" && !known) return this.#answer(call, { name: "ProviderTimeout", error: "provider_timeout: no answer in time" }, id);
    return this.#answer(call, { id });
  }

  #answer(call: ProviderCall, body: { id?: string; error?: string; name?: string }, charged?: string) {
    Object.assign(call, body, charged && { id: charged });
    return Response.json(body, { status: body.error ? 402 : 200 });
  }

  /** Charges the provider made for an order: one per idempotency key. */
  charges(orderId: string) {
    const made = this.calls.filter((c) => c.call === "charge" && c.idempotencyKey.startsWith(`chargeCard:${orderId}:`) && c.id);
    return new Set(made.map((c) => c.id)).size;
  }
}

function start(persist: string, provider: Provider) {
  return new Miniflare({
    ...convertV4MiniflareOptions({
      modules: true,
      script: code,
      compatibilityDate: "2026-11-01",
      compatibilityFlags: ["nodejs_compat"],
      durableObjects: {
        Order: { className: "Order", useSQLite: true },
        Payment: { className: "Payment", useSQLite: true },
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
const pathOf = (view: View) => view.journal.filter((e) => e.kind === "transition" && e.actor === "payment").map((e) => `${e.event.type.replace(/^(xstate\.(?:done|error)\.actor|xstate\.after)\..*$/, "$1")}→${JSON.stringify(e.to)}`);

async function happy(card: string, state: string) {
  const persist = await mkdtemp(join(work, `${card}-`));
  const provider = new Provider();
  const mf = start(persist, provider);
  try {
    const client = new Client(mf);
    const order = `probe-${card}`;
    await client.checkout(order, card);
    const { payment } = await client.settle(order, state);
    // Let the last alarm writes land.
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
async function restart() {
  const persist = await mkdtemp(join(work, "restart-"));
  const provider = new Provider();
  const order = "probe-restart";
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
  const first = start(persist, provider);
  await new Client(first).checkout(order, "4242");
  await reached;
  await first.dispose();
  release();

  const startedAt = Date.now();
  const second = start(persist, provider);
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

try {
  const charged = await happy("4242", "confirmed");
  const flaky = await happy("0119", "confirmed");
  const declined = await happy("0002", "declined");
  const restarted = await restart();
  console.log(JSON.stringify({ charged, flaky, declined, restarted }, null, 2));

  // The statechart does what the model says.
  assert.deepEqual(charged.path, ['xstate.init→"idle"', 'payment.charge→"charging"', 'xstate.done.actor→"charged"'], "4242 path");
  assert.deepEqual(flaky.path, ['xstate.init→"idle"', 'payment.charge→"charging"', 'xstate.error.actor→"retrying"', 'xstate.after→"charging"', 'xstate.done.actor→"charged"'], "0119 path");
  assert.deepEqual(declined.path, ['xstate.init→"idle"', 'payment.charge→"charging"', 'xstate.error.actor→"declined"'], "0002 path");
  assert.equal(flaky.providerCalls, 2, "0119: two calls, one charge");
  // Restarted mid-charge: one charge at the provider, under one key, and the machines agree on it.
  assert.equal(restarted.chargesMade, 1, "restart: charges made");
  assert.equal(restarted.idempotencyKeys.length, 1, "restart: one idempotency key");
  assert.equal(restarted.paymentChargeId, restarted.orderChargeId, "restart: Order and Payment agree");
  // durability owns the alarm: no Lifecycle job, on either object.
  for (const run of [charged, flaky, declined]) {
    assert.deepEqual(run.payment.jobs, [], "no Payment jobs");
    assert.deepEqual(run.order.jobs, [], "no Order jobs");
  }

  const row = (label: string, value: number) => `| ${label} | ${value} |`;
  console.log(
    [
      "\n| Per checkout | count |",
      "| --- | --- |",
      row("Payment rows written (SQL + KV), card 4242", charged.payment.rowsWritten),
      row("Payment alarm writes (set + delete), card 4242", charged.payment.setAlarm + charged.payment.deleteAlarm),
      row("Order rows written, card 4242", charged.order.rowsWritten),
      row("Order alarm writes, card 4242", charged.order.setAlarm + charged.order.deleteAlarm),
      row("Payment rows written, card 0119", flaky.payment.rowsWritten),
      row("Payment alarm writes, card 0119", flaky.payment.setAlarm + flaky.payment.deleteAlarm),
      row("Restart mid-charge: provider calls", restarted.providerCalls),
      row("Restart mid-charge: charges made", restarted.chargesMade),
    ].join("\n"),
  );
  console.log("\n✓ durability probe passed");
} finally {
  await rm(work, { recursive: true, force: true });
}

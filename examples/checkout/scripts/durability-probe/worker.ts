// The Worker that scripts/durability-probe.ts runs in Miniflare: the checkout's objects, a
// provider the probe counts, and meters on each object's storage.
import { DurableObject, env as workerEnv } from "cloudflare:workers";
import { createAsyncLogic, type EventFromLogic } from "xstate";
import { DurableMachine } from "durable-machines";
import type { Envelope } from "durable-machines/protocol";
import { paymentMachine } from "../../src/machines/payment";
import { Order as CheckoutOrder, Payment as CheckoutPayment, paymentProvider } from "../../src/worker/objects";

type ProbeEnv = Env & { PROVIDER: Fetcher };
type Call = "charge" | "refund";

/** Rows each object writes and alarms it sets, by statement. */
type Meter = { statements: Map<string, { calls: number; cursors: Array<{ rowsWritten: number }> }>; kv: number; setAlarm: number; deleteAlarm: number };
const meters = new Map<string, Meter>();

/** Counts writes on this object's storage. Call before the object's fields are built: they grab storage. */
function meter(ctx: DurableObjectState) {
  const m: Meter = { statements: new Map(), kv: 0, setAlarm: 0, deleteAlarm: 0 };
  meters.set(ctx.id.toString(), m);
  const { storage } = ctx;
  const { sql, kv } = storage;
  if (storage.sql !== sql || storage.kv !== kv) throw new Error("storage.sql or storage.kv isn't one object: can't meter it");
  const exec = sql.exec;
  sql.exec = function (this: SqlStorage, query: string, ...bindings: unknown[]) {
    const cursor = exec.call(this, query, ...bindings);
    const key = statementOf(query);
    const entry = m.statements.get(key) ?? { calls: 0, cursors: [] };
    entry.calls++;
    entry.cursors.push(cursor);
    m.statements.set(key, entry);
    return cursor;
  } as typeof sql.exec;
  const put = kv.put;
  kv.put = function (...args: Parameters<typeof put>) {
    m.kv++;
    return put.apply(this, args);
  };
  const del = kv.delete;
  kv.delete = function (...args: Parameters<typeof del>) {
    m.kv++;
    return del.apply(this, args);
  };
  const setAlarm = storage.setAlarm;
  storage.setAlarm = function (...args: Parameters<typeof setAlarm>) {
    m.setAlarm++;
    return setAlarm.apply(this, args);
  };
  // durability writes its alarm inside storage.transaction(): count those too.
  const transaction = storage.transaction;
  storage.transaction = function (this: DurableObjectStorage, closure: (txn: DurableObjectTransaction) => Promise<unknown>) {
    return transaction.call(this, (txn) => {
      const set = txn.setAlarm;
      const del = txn.deleteAlarm;
      txn.setAlarm = (...args: Parameters<typeof set>) => (m.setAlarm++, set.apply(txn, args));
      txn.deleteAlarm = (...args: Parameters<typeof del>) => (m.deleteAlarm++, del.apply(txn, args));
      return closure(txn);
    });
  } as typeof storage.transaction;
  const deleteAlarm = storage.deleteAlarm;
  storage.deleteAlarm = function (...args: Parameters<typeof deleteAlarm>) {
    m.deleteAlarm++;
    return deleteAlarm.apply(this, args);
  };
}

/** `INSERT INTO cf_agents_jobs`, `UPDATE durability_calls`, … */
function statementOf(query: string) {
  const q = query.replace(/\s+/g, " ").trim();
  const match = /^(INSERT(?: OR \w+)? INTO|UPDATE|DELETE FROM|CREATE (?:UNIQUE )?\w+(?: IF NOT EXISTS)?|DROP \w+(?: IF EXISTS)?) "?(\w+)/i.exec(q);
  return match ? `${match[1]!.toUpperCase()} ${match[2]}` : (q.split(" ")[0] ?? "").toUpperCase();
}

function report(ctx: DurableObjectState) {
  const m = meters.get(ctx.id.toString());
  if (!m) return null;
  const statements = Object.fromEntries(
    [...m.statements]
      .map(([key, { calls, cursors }]) => [key, { calls, rowsWritten: cursors.reduce((sum, c) => sum + c.rowsWritten, 0) }] as const)
      .filter(([, s]) => s.rowsWritten > 0),
  );
  const sqlRows = Object.values(statements).reduce((sum, s) => sum + s.rowsWritten, 0);
  // Read after the totals, so these reads don't count.
  const has = (table: string) => ctx.storage.sql.exec("SELECT name FROM sqlite_master WHERE name = ?", table).toArray().length > 0;
  const jobs = has("cf_agents_jobs") ? ctx.storage.sql.exec<{ id: string; fn: string }>("SELECT id, fn FROM cf_agents_jobs").toArray() : [];
  const hasCalls = has("durability_calls");
  const calls = hasCalls ? ctx.storage.sql.exec("SELECT id, status, attempt FROM durability_calls").toArray() : [];
  return { rowsWritten: sqlRows + m.kv, sqlRows, kvWrites: m.kv, setAlarm: m.setAlarm, deleteAlarm: m.deleteAlarm, statements, jobs, calls };
}

/** The probe's provider: a service binding to the Node process, which counts every call. */
async function callProvider(env: ProbeEnv, payment: string, call: Call, body: { card?: string; tries?: number; idempotencyKey: string | null }, signal?: AbortSignal) {
  const response = await env.PROVIDER.fetch(`http://provider/${call}`, { method: "POST", body: JSON.stringify({ ...body, payment }), signal });
  const result = await response.json<{ id?: string; error?: string }>();
  if (!response.ok || !result.id) throw new Error(result.error ?? `Provider answered ${response.status}`);
  return result.id;
}

export class Order extends CheckoutOrder {
  constructor(ctx: DurableObjectState, env: Env) {
    meter(ctx);
    super(ctx, env);
  }

  metrics() {
    return report(this.ctx);
  }
}

// The Payment's provider calls go to the probe, which counts them.
paymentProvider.call = (call, { orderId = "", card, tries, idempotencyKey, signal }) =>
  callProvider(workerEnv as ProbeEnv, orderId, call, { card, tries, idempotencyKey }, signal);

/** This branch's Payment: provider calls are durability operations. */
export class Payment extends CheckoutPayment {
  constructor(ctx: DurableObjectState, env: Env) {
    meter(ctx);
    super(ctx, env);
  }

  metrics() {
    return report(this.ctx);
  }
}

/** The Payment on `main`, unchanged but for the provider: invokes run in memory and restart after a restore. The "before" bundle runs it on main's DurableMachine. */
export class LegacyPayment extends DurableObject<Env> {
  readonly machine: DurableMachine<typeof paymentMachine>;

  constructor(ctx: DurableObjectState, env: Env) {
    meter(ctx);
    super(ctx, env);
    const provider = (call: Call, card?: string, tries = 0) => callProvider(env as ProbeEnv, ctx.id.name ?? "", call, { card, tries, idempotencyKey: null });
    this.machine = new DurableMachine(this, paymentMachine, {
      input: (orderId) => ({ orderId }),
      actors: {
        chargeCard: createAsyncLogic({
          run: async ({ input }: { input: { orderId: string; amount: number; card: "4242" | "0002" | "0119"; attempt: number; tries: number } }) => {
            await this.machine.hold("provider", "charge card");
            return { chargeId: await provider("charge", input.card, input.tries) };
          },
        }),
        refundCharge: createAsyncLogic({
          run: async ({ input: _ }: { input: { chargeId: string } }) => {
            await this.machine.hold("provider", "refund");
            return { refundId: await provider("refund") };
          },
        }),
      },
      actions: { toOrder: ({ orderId, event }) => this.machine.deliver("Order", orderId, event) },
      pace: 700,
    });
  }

  send(event: EventFromLogic<typeof paymentMachine>, envelope?: Envelope) {
    return this.machine.send(event, envelope);
  }

  view() {
    return this.machine.view();
  }

  metrics() {
    return report(this.ctx);
  }
}

export default {
  async fetch(request, env) {
    const [, route, kind, name = ""] = new URL(request.url).pathname.split("/");
    const namespace = kind === "payment" ? env.Payment : env.Order;
    const stub = namespace.getByName(decodeURIComponent(name)) as unknown as {
      send(event: unknown): Promise<unknown>;
      view(): Promise<unknown>;
      metrics(): Promise<unknown>;
    };
    if (route === "send") return Response.json(await stub.send(await request.json()));
    if (route === "view") return Response.json(await stub.view());
    if (route === "metrics") return Response.json(await stub.metrics());
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;

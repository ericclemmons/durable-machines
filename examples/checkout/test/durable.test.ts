// The durable parts the model paths don't reach: crashes mid-flight, timers, retries,
// repeated messages and deliveries that fail.
import { abortAllDurableObjects, env, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import type { MachineView, SendResult } from "durable-machines/protocol";
import { provider, type Order, type Payment } from "../src/worker/objects";
import { viewOf } from "./driver";
import { ADDRESS, MUG } from "./model";

async function until(read: () => Promise<MachineView>, done: (view: MachineView) => boolean, ms = 20_000) {
  const end = Date.now() + ms;
  let view = await read();
  while (!done(view) && Date.now() < end) {
    await scheduler.wait(100);
    view = await read();
  }
  return view;
}

const post = (orderId: string, body: unknown) =>
  exports.default.fetch(`http://example.com/checkout/api/orders/${orderId}`, { method: "POST", body: JSON.stringify(body) }).then((r) => r.json<SendResult>());

/** Add a mug, check out and pay with `card`. */
async function checkout(orderId: string, card: string) {
  await post(orderId, { type: "ADD_ITEM", sku: MUG.sku });
  await post(orderId, { type: "CHECKOUT" });
  return post(orderId, { type: "SUBMIT", address: ADDRESS, card });
}

/** Only the Order is read: nothing but its own alarms may wake the Payment. */
const orderIn = (orderId: string, value: string, ms?: number) => until(() => viewOf(env.Order.getByName(orderId)), (v) => v.root.value === value, ms);
const paymentIn = (orderId: string, value: string) => until(() => viewOf(payments.getByName(orderId)), (v) => v.root.value === value);

type Receiver = { getByName(name: string): { send(event: unknown, envelope?: unknown): Promise<SendResult> } };

const payments = env.Payment;
const bindings = env as unknown as Record<string, unknown>;

/**
 * Swap the `Payment` binding the Order delivers through, as a network fault would.
 * The objects share the test's `env`, so `afterEach` puts the real one back.
 */
function faultPayment(wrap: (real: Receiver) => Receiver) {
  bindings.Payment = wrap(payments as unknown as Receiver);
}
afterEach(() => {
  bindings.Payment = payments;
});

const setPace = async (orderId: string, order: number, payment: number) => {
  await runInDurableObject(env.Order.getByName(orderId), (o: Order) => o.machine.setClock({ playing: true, pace: order }));
  await runInDurableObject(payments.getByName(orderId), (p: Payment) => p.machine.setClock({ playing: true, pace: payment }));
};

describe("crashes", () => {
  it("resumes a charge that was in flight when every object crashed", async () => {
    await checkout("crash-charging", "4242");
    expect((await paymentIn("crash-charging", "charging")).root.value).toBe("charging");
    await abortAllDurableObjects();
    // Before the fix, the Payment slept until something called it, and the Order waited in `payment` for good.
    expect((await orderIn("crash-charging", "confirmed", 25_000)).root.value).toBe("confirmed");
  });

  it("fires a retry timer after every object crashed", async () => {
    await checkout("crash-retrying", "0119");
    expect((await paymentIn("crash-retrying", "retrying")).root.value).toBe("retrying");
    await abortAllDurableObjects();
    expect((await orderIn("crash-retrying", "confirmed")).root.value).toBe("confirmed");
    const journal = (await viewOf(payments.getByName("crash-retrying"))).journal.map((e) => `${e.kind} ${e.event.type}`);
    expect(journal).toContain("restored xstate.init");
    expect(journal).toContain("transition xstate.after");
  });

  it("delivers an outbox message that was waiting when every object crashed", async () => {
    // The Order's default pace keeps the charge in the outbox for 700 ms.
    await checkout("crash-outbox", "4242");
    expect((await viewOf(env.Order.getByName("crash-outbox"))).outbox).toHaveLength(1);
    await abortAllDurableObjects();
    expect((await orderIn("crash-outbox", "confirmed")).root.value).toBe("confirmed");
  });

  it("delivers an outbox message an older version left as a Lifecycle job", async () => {
    const orderId = "lifecycle-job";
    await setPace(orderId, 60_000, 0);
    await checkout(orderId, "4242");
    // Make the waiting message look like one 0.2 wrote: a Lifecycle `deliver` job, due now.
    await runInDurableObject(env.Order.getByName(orderId), (_order: Order, state) => {
      const { sql } = state.storage;
      const [row] = sql.exec<{ id: string; delivery: string }>("SELECT id, delivery FROM xstate_outbox").toArray();
      expect(row).toBeDefined();
      sql.exec("DELETE FROM xstate_outbox");
      // The columns this needs from agents' table; Lifecycle creates it only once a job is pushed.
      sql.exec("CREATE TABLE IF NOT EXISTS cf_agents_jobs (id TEXT PRIMARY KEY, capability TEXT NOT NULL, fn TEXT NOT NULL, time INTEGER NOT NULL, payload TEXT)");
      sql.exec("INSERT INTO cf_agents_jobs (id, capability, fn, time, payload) VALUES (?, 'xstate', 'deliver', ?, ?)", row!.id, Date.now(), row!.delivery);
      sql.exec("INSERT INTO cf_agents_jobs (id, capability, fn, time) VALUES ('xstate-prune-journal', 'xstate', 'prune-journal', ?)", Date.now() + 86_400_000);
    });
    await abortAllDurableObjects();
    const view = await orderIn(orderId, "confirmed");
    expect(view.root.value).toBe("confirmed");
    expect(view.journal.filter((e) => e.kind === "dead-letter")).toEqual([]);
    await runInDurableObject(env.Order.getByName(orderId), (_order: Order, state) => {
      expect(state.storage.sql.exec("SELECT count(*) AS n FROM cf_agents_jobs").one().n).toBe(0);
      expect(state.storage.sql.exec("SELECT count(*) AS n FROM xstate_outbox").one().n).toBe(0);
    });
    // The Payment charged once.
    expect((await viewOf(payments.getByName(orderId))).journal.filter((e) => e.event.type === "payment.charge")).toHaveLength(1);
  });
});

describe("messages", () => {
  it("processes a repeated message once", async () => {
    const order = env.Order.getByName("repeat");
    const envelope = { messageId: "m-1", from: "Test/repeat" };
    const add = { type: "ADD_ITEM", item: MUG } as const;
    expect(await order.send(add, envelope)).toMatchObject({ ok: true, value: "cart" });
    expect(await order.send(add, envelope)).toMatchObject({ ok: true, value: "cart", duplicate: true });
    const view = await viewOf(order);
    expect(view.root.context.items).toHaveLength(1);
    expect(view.journal.at(-1)?.kind).toBe("duplicate");
  });

  it("declines the order when the Payment refuses the charge, and a retry goes through", async () => {
    const orderId = "refused";
    await post(orderId, { type: "ADD_ITEM", sku: MUG.sku });
    faultPayment(() => ({ getByName: () => ({ send: async () => ({ ok: false, error: "closed for the day" }) }) }));
    await post(orderId, { type: "CHECKOUT" });
    await post(orderId, { type: "SUBMIT", address: ADDRESS, card: "4242" });
    const declined = await orderIn(orderId, "declined");
    expect(declined.root.context.notice).toBe(`Couldn't reach the payment service: Rejected by Payment/${orderId}: closed for the day`);
    expect(declined.deadLetters).toBe(1);

    bindings.Payment = payments;
    await post(orderId, { type: "RETRY", card: "4242" });
    expect((await orderIn(orderId, "confirmed")).root.value).toBe("confirmed");
  });

  it("retries a delivery that keeps failing, then declines the order", async () => {
    const orderId = "unreachable";
    await post(orderId, { type: "ADD_ITEM", sku: MUG.sku });
    faultPayment(() => ({ getByName: () => ({ send: async () => Promise.reject(new Error("network down")) }) }));
    await post(orderId, { type: "CHECKOUT" });
    await post(orderId, { type: "SUBMIT", address: ADDRESS, card: "4242" });
    const view = await orderIn(orderId, "declined", 30_000);
    const kinds = view.journal.map((e) => e.kind);
    // The outbox tries 5 times; each failure is journaled before the message is given up.
    expect(kinds.filter((k) => k === "retrying")).toHaveLength(5);
    expect(kinds).toContain("dead-letter");
    expect(view.root.context.notice).toMatch(/^Couldn't reach the payment service: Gave up: network down/);
  });

  /** The Payment gets every charge, but each answer to the Order's outbox is lost after `ms`, so the outbox gives up. */
  const answersLost =
    (ms: number) =>
    (real: Receiver): Receiver => ({
      getByName: (name) => ({
        send: async (event, envelope) => {
          await real.getByName(name).send(event, envelope);
          await scheduler.wait(ms);
          throw new Error("connection reset");
        },
      }),
    });

  it("delivers once when two deliver runs overlap", async () => {
    // A run that timed out is retried while it still goes on. Here the first send is slow and
    // succeeds; a second run on its own would fail fast and, on its last attempt, give up.
    const orderId = "overlap";
    await setPace(orderId, 60_000, 0);
    let sends = 0;
    faultPayment((real) => ({
      getByName: (name) => ({
        send: async (event, envelope) => {
          sends++;
          if (sends > 1) throw new Error("connection reset");
          await scheduler.wait(500);
          return real.getByName(name).send(event, envelope);
        },
      }),
    }));
    await checkout(orderId, "4242");
    await runInDurableObject(env.Order.getByName(orderId), async (order: Order, state) => {
      state.storage.sql.exec("UPDATE xstate_outbox SET due = 0, attempts = 4");
      const deliverDue = (order.machine as unknown as Record<symbol, () => Promise<void>>)[Symbol.for("durable-machines.deliverDue")]!.bind(order.machine);
      await Promise.all([deliverDue(), deliverDue()]);
    });
    expect(sends).toBe(1);
    const view = await orderIn(orderId, "confirmed");
    expect(view.root.value).toBe("confirmed");
    expect(view.journal.filter((e) => e.kind === "dead-letter" || e.event.type === "outbox.failed")).toEqual([]);
  });

  it("doesn't set the deliver alarm in the past for a row another run is still sending", async () => {
    const orderId = "overlap-hung";
    await setPace(orderId, 60_000, 0);
    faultPayment((real) => ({
      getByName: (name) => ({
        send: async (event, envelope) => {
          await scheduler.wait(1_500);
          return real.getByName(name).send(event, envelope);
        },
      }),
    }));
    await checkout(orderId, "4242");
    await runInDurableObject(env.Order.getByName(orderId), async (order: Order, state) => {
      const { sql } = state.storage;
      sql.exec("UPDATE xstate_outbox SET due = 0");
      const deliverDue = (order.machine as unknown as Record<symbol, () => Promise<void>>)[Symbol.for("durable-machines.deliverDue")]!.bind(order.machine);
      const hung = deliverDue();
      await scheduler.wait(50);
      // The second run finds only the hung row, overdue since 1970. It leaves the alarm to the
      // hung run, which sets it when it finishes.
      await deliverDue();
      const past = sql.exec("SELECT scheduled_at FROM durability_alarms WHERE name LIKE '%deliver%' AND scheduled_at <= ?", Date.now()).toArray();
      expect(past).toEqual([]);
      await hung;
    });
    expect((await orderIn(orderId, "confirmed")).root.value).toBe("confirmed");
  });

  it("confirms a declined order when the Payment took the charge after all", async () => {
    // The outbox gives up within 4 s; the Payment's 5 s pace makes its answer come later.
    const orderId = "lost-answer";
    await setPace(orderId, 0, 5_000);
    await post(orderId, { type: "ADD_ITEM", sku: MUG.sku });
    faultPayment(answersLost(0));
    await post(orderId, { type: "CHECKOUT" });
    await post(orderId, { type: "SUBMIT", address: ADDRESS, card: "4242" });
    expect((await orderIn(orderId, "declined")).deadLetters).toBe(1);
    // Before the fix, the Order ignored this PAID: the money was taken and the order stayed declined.
    const view = await orderIn(orderId, "confirmed", 30_000);
    expect(view.root.value).toBe("confirmed");
    expect(view.journal.map((e) => `${e.kind} ${e.event.type} ${JSON.stringify(e.from)}`)).toContain('transition PAID "declined"');
    expect((await viewOf(payments.getByName(orderId))).root.value).toBe("charged");
  });

  it("keeps a paid order confirmed when the failure for its charge arrives late", async () => {
    // The Payment answers in about 1 s; each lost answer takes 1.5 s, so the outbox gives up after it.
    const orderId = "late-failure";
    await setPace(orderId, 0, 0);
    await post(orderId, { type: "ADD_ITEM", sku: MUG.sku });
    faultPayment(answersLost(1_500));
    await post(orderId, { type: "CHECKOUT" });
    await post(orderId, { type: "SUBMIT", address: ADDRESS, card: "4242" });
    expect((await orderIn(orderId, "confirmed")).root.value).toBe("confirmed");
    const settled = await until(() => viewOf(env.Order.getByName(orderId)), (v) => v.deadLetters > 0, 30_000);
    expect(settled.deadLetters).toBe(1);
    // Before the fix, the late failure moved the paid order to `declined`.
    expect(settled.root.value).toBe("confirmed");
    expect(settled.root.context.notice).toMatch(/^Couldn't reach Payment\/late-failure: Gave up: connection reset/);
  });
});

describe("operations", () => {
  it("charges a card once when the provider's answer to the first try was lost", async () => {
    // Card 0119 is charged on the first try, but the answer times out. The machine tries again
    // (a new operation, visible as `retrying`) with the same idempotency key, and gets that charge.
    const orderId = "idempotent";
    await setPace(orderId, 0, 0);
    await checkout(orderId, "0119");
    const view = await orderIn(orderId, "confirmed");
    expect(view.root.value).toBe("confirmed");
    const payment = await viewOf(payments.getByName(orderId));
    expect(payment.journal.map((e) => `${e.kind} ${JSON.stringify(e.to)}`)).toContain('transition "retrying"');
    const keys = [...provider.outcomes.keys()].filter((key) => key.startsWith(`chargeCard:${orderId}:`));
    expect(keys).toEqual([`chargeCard:${orderId}:0:1`]);
    const outcome = provider.outcomes.get(keys[0]!)!;
    expect(outcome._tag === "Success" && outcome.value).toBe(payment.root.context.chargeId);
    // One durable operation per try. The first try's row goes once the second starts.
    await runInDurableObject(payments.getByName(orderId), (_payment: Payment, state) => {
      const ids = state.storage.sql.exec<{ id: string }>("SELECT id FROM durability_calls ORDER BY id").toArray().map((r) => r.id);
      expect(ids).toEqual([`chargeCard:${orderId}:0:1:1`]);
    });
  });
});

describe("operation failures", () => {
  it("retries a refund that failed, as a new try of the same refund", async () => {
    const orderId = "refund-retry";
    await setPace(orderId, 0, 0);
    await checkout(orderId, "4242");
    await orderIn(orderId, "confirmed");
    provider.failRefunds = 1;
    await post(orderId, { type: "REFUND" });
    const failed = await until(() => viewOf(payments.getByName(orderId)), (v) => v.root.value === "charged" && v.root.context.reason !== null);
    expect(failed.root.context.reason).toBe("Refund service unavailable");
    // Before the fix, both refund calls had one operation id, and the second got the stored failure.
    await runInDurableObject(payments.getByName(orderId), (payment: Payment) => payment.machine.send({ type: "payment.refund", orderId }));
    expect((await paymentIn(orderId, "refunded")).root.value).toBe("refunded");
    await runInDurableObject(payments.getByName(orderId), (_payment: Payment, state) => {
      // The failed try's row went when the second try started.
      const ids = state.storage.sql.exec<{ id: string }>("SELECT id FROM durability_calls WHERE id LIKE 'refundCharge:%'").toArray().map((r) => r.id);
      expect(ids).toEqual([`refundCharge:${failed.root.context.chargeId}:2`]);
    });
  });

  it("asks again with the same key after an operation timeout, and never declines", async () => {
    // The provider takes the money, then never answers: the attempt times out (5 s). Whether the
    // card was charged is unknown, so the Payment retries the same attempt instead of failing it,
    // which would let the Order's next attempt charge the card again under a new key.
    const orderId = "op-timeout";
    await setPace(orderId, 0, 0);
    provider.hang.set(`chargeCard:${orderId}:0:1`, 1);
    await checkout(orderId, "4242");
    const view = await orderIn(orderId, "confirmed", 30_000);
    expect(view.root.value).toBe("confirmed");
    const payment = await viewOf(payments.getByName(orderId));
    expect(payment.journal.map((e) => `${e.kind} ${JSON.stringify(e.to)}`)).toContain('transition "retrying"');
    expect(payment.journal.some((e) => JSON.stringify(e.to) === '"declined"')).toBe(false);
    expect([...provider.outcomes.keys()].filter((key) => key.startsWith(`chargeCard:${orderId}:`))).toEqual([`chargeCard:${orderId}:0:1`]);
    expect(payment.root.context.chargeId).toBe((provider.outcomes.get(`chargeCard:${orderId}:0:1`) as { value?: string }).value);
  });

  it("asks again with the same key after a 5xx, and never declines", async () => {
    const orderId = "unavailable";
    await setPace(orderId, 0, 0);
    provider.unavailable = 1;
    await checkout(orderId, "4242");
    expect((await orderIn(orderId, "confirmed")).root.value).toBe("confirmed");
    const payment = await viewOf(payments.getByName(orderId));
    const to = payment.journal.map((e) => JSON.stringify(e.to));
    expect(to).toContain('"retrying"');
    expect(to).not.toContain('"declined"');
    expect(payment.root.context.reason).toBe("503 Service Unavailable");
  });

  it("asks again with the same key when evictions use up a try's attempts", async () => {
    // Each attempt hangs, and the objects stop under it: three times, all the try has.
    const orderId = "exhausted";
    const key = `chargeCard:${orderId}:0:1`;
    await setPace(orderId, 0, 0);
    provider.hang.set(key, 3);
    await checkout(orderId, "4242");
    const attemptOf = () =>
      runInDurableObject(payments.getByName(orderId), (_payment: Payment, state) =>
        state.storage.sql.exec<{ attempt: number }>("SELECT attempt FROM durability_calls WHERE id = ?", `${key}:0`).toArray()[0]?.attempt ?? 0,
      );
    for (let n = 1; n <= 3; n++) {
      const end = Date.now() + 4_000;
      while ((await attemptOf()) < n && Date.now() < end) await scheduler.wait(50);
      expect(await attemptOf()).toBe(n);
      await abortAllDurableObjects();
    }
    expect((await orderIn(orderId, "confirmed", 30_000)).root.value).toBe("confirmed");
    const payment = await viewOf(payments.getByName(orderId));
    const to = payment.journal.map((e) => `${(e.event as { error?: { name?: string } }).error?.name} ${JSON.stringify(e.to)}`);
    expect(to).toContain('DurableAttemptsExhaustedError "retrying"');
    expect(to.some((entry) => entry.endsWith('"declined"'))).toBe(false);
    expect([...provider.outcomes.keys()].filter((k) => k.startsWith(`chargeCard:${orderId}:`))).toEqual([key]);
  });

  it("doesn't count time held for the clock against the operation timeout", async () => {
    // A 6 s pace holds every provider call longer than the 5 s timeout.
    const orderId = "held";
    await setPace(orderId, 0, 6_000);
    await checkout(orderId, "4242");
    const view = await orderIn(orderId, "confirmed", 30_000);
    expect(view.root.value).toBe("confirmed");
    const payment = await viewOf(payments.getByName(orderId));
    expect(payment.journal.some((e) => JSON.stringify(e.to) === '"retrying"')).toBe(false);
  });
});

describe("retention", () => {
  /** Refund a paid order, then pretend it finished 31 days ago and crash it, so `expire` is overdue on the next start. */
  async function refundedLongAgo(orderId: string, orderPace: number) {
    await setPace(orderId, 0, 0);
    await checkout(orderId, "4242");
    await orderIn(orderId, "confirmed");
    await setPace(orderId, orderPace, 0);
    await post(orderId, { type: "REFUND" });
    expect((await orderIn(orderId, "refund")).root.status).toBe("done");
    await runInDurableObject(env.Order.getByName(orderId), (_order: Order, state) => {
      expect(state.storage.kv.get("xstate:done-at")).toBeTypeOf("number");
      state.storage.kv.put("xstate:done-at", Date.now() - 31 * 86_400_000);
    });
    await abortAllDurableObjects();
    await viewOf(env.Order.getByName(orderId));
  }

  it("deletes a refunded order once it has been done long enough, and keeps a tombstone", async () => {
    const orderId = "retention";
    await refundedLongAgo(orderId, 0);
    let after: SendResult = { ok: true, value: undefined };
    const end = Date.now() + 10_000;
    while (after.ok !== false && Date.now() < end) {
      await scheduler.wait(200);
      after = await post(orderId, { type: "ADD_ITEM", sku: MUG.sku }).catch((): SendResult => ({ ok: true, value: undefined }));
    }
    // Deleted: it rejects messages instead of starting a new order.
    expect(after).toMatchObject({ ok: false, error: expect.stringMatching(/was deleted on .* \(deleteWhenDone\)/) });
    await runInDurableObject(env.Order.getByName(orderId), async (_order: Order, state) => {
      expect(await state.storage.getAlarm()).toBeNull();
      expect([...state.storage.kv.list()].map(([key]) => key)).toEqual(["xstate:deleted"]);
      // durability creates its (empty) schema when the object starts; nothing is scheduled in it.
      expect(state.storage.sql.exec("SELECT count(*) AS n FROM durability_alarms").one().n).toBe(0);
      const tables = state.storage.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'").toArray().map((r) => r.name);
      expect(tables).not.toContain("xstate_outbox");
    });
    // `reset()` brings it back as a new order.
    await runInDurableObject(env.Order.getByName(orderId), (order: Order) => order.machine.reset());
    expect((await viewOf(env.Order.getByName(orderId))).root.value).toBe("idle");
  });

  it("waits for the outbox to empty before deleting", async () => {
    const orderId = "retention-outbox";
    // The refund for the Payment waits in the outbox for a minute.
    await refundedLongAgo(orderId, 60_000);
    await scheduler.wait(2_500);
    const view = await viewOf(env.Order.getByName(orderId));
    expect(view.root.value).toBe("refund");
    expect(view.outbox).toHaveLength(1);
  });
});

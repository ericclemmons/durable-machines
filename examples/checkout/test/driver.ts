// Drives the real Order and Payment Durable Objects through a model path.
import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { expect } from "vitest";
import type { JournalEntry, MachineView } from "durable-machines/protocol";
import type { Order, Payment } from "../src/worker/objects";
import { assertTestCoverage, testPaths, type TestSut } from "@xstate/test/paths";
import { transition, type EventFromLogic, type SnapshotFrom } from "xstate";
import { orderMachine, totalOf } from "../src/machines/order";
import { edgeOf, input, labelOf, shopperEvents, type Path } from "./model";

type OrderStep = SnapshotFrom<typeof orderMachine>;
type OrderEvent = EventFromLogic<typeof orderMachine>;

/** Every transition and state the running objects journaled, across all paths. */
export const observed = { order: { states: new Set<string>(), edges: new Set<string>() }, payment: { states: new Set<string>(), edges: new Set<string>() } };

/** What the tests compare: the state, and the context a shopper sees. */
const projectionOf = (value: unknown, context: Record<string, unknown>) => ({
  value,
  items: (context.items as Array<{ sku: string }>).map((item) => item.sku),
  card: context.card,
  attempts: context.attempts,
  notice: context.notice,
  paid: context.chargeId !== null,
});

const modelProjection = (state: OrderStep) => projectionOf(state.value, state.context as never);

/** The Payment's answer the model gives in `payment`, if the Order waits for one. */
const answerOf = (state: OrderStep) => shopperEvents(state).find((e) => e.type === "PAID" || e.type === "FAIL");

/** Where the model rests once the Payment has answered: past `payment`, which only lasts while a charge is in flight. */
function settledProjection(state: OrderStep) {
  const answer = state.value === "payment" ? answerOf(state) : undefined;
  return modelProjection(answer ? transition(orderMachine, state, answer)[0] : state);
}
const viewProjection = (view: MachineView) => projectionOf(view.root.value, view.root.context);

/** RPC types can't carry `MachineView`'s `unknown` fields, so the stub's `view()` is typed here. */
export const viewOf = (stub: { view(): unknown }) => stub.view() as Promise<MachineView>;

const objects = (orderId: string) => ({ order: env.Order.getByName(orderId), payment: env.Payment.getByName(orderId) });

/** Wait until `read` returns something `done` accepts, or give up after `ms`. */
async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  let value = await read();
  while (!done(value) && Date.now() < end) {
    await scheduler.wait(50);
    value = await read();
  }
  return value;
}

/** Send a shopper's command through the Worker, as the page does. */
async function command(orderId: string, event: OrderEvent) {
  const body = event.type === "ADD_ITEM" ? { type: "ADD_ITEM", sku: event.item.sku } : event;
  const response = await exports.default.fetch(`http://example.com/checkout/api/orders/${orderId}`, { method: "POST", body: JSON.stringify(body) });
  expect(response.status, labelOf(event)).toBe(200);
  return (await response.json()) as { ok: boolean; value?: unknown; error?: string };
}

/** Work an object still has in flight: pending durability calls, a pending `wake` (a timer), and outbox messages. The daily `prune` alarm is always pending. */
function inFlight(stub: DurableObjectStub<Order | Payment>) {
  return runInDurableObject(stub, async (o: Order | Payment, state) => {
    // Restoring reattaches invokes to their durable calls.
    await o.machine.start();
    const { sql } = state.storage;
    const count = (table: string, where = "") =>
      sql.exec("SELECT name FROM sqlite_master WHERE name = ?", table).toArray().length
        ? sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} ${where}`).one().n
        : 0;
    return count("durability_calls", "WHERE status = 'pending'") + count("durability_alarms", "WHERE status = 'pending' AND name = 'wake'") + count("xstate_outbox");
  });
}

/** Wait until neither object has work in flight. */
async function settle(orderId: string) {
  const { order, payment } = objects(orderId);
  const busy = async () => (await inFlight(order)) + (await inFlight(payment));
  expect(await until(busy, (n) => n === 0), `${orderId} settles`).toBe(0);
}

/** Stop the object and drop its memory; the next call restores it from storage. */
async function evict(stub: DurableObjectStub) {
  // Rejects when the object isn't running, which is fine: then it has nothing in memory.
  await evictDurableObject(stub).catch(() => {});
}

export type RunOptions = { evict: boolean };

/**
 * Run one path with `@xstate/test`. The driver sends each event to the real objects,
 * and the runner compares the Order with the model after every step. With `evict`,
 * both objects are evicted after every step, so each step starts from a restored snapshot.
 * Evicting waits for work in flight, so a charge started before it finishes: these runs
 * wait for both objects to settle, then compare with where the model rests after the
 * Payment's answer.
 */
export async function runPath(path: Path, orderId: string, { evict: evicting }: RunOptions) {
  const { order, payment } = objects(orderId);
  // No pacing between hops: the tests don't need to watch them travel.
  await runInDurableObject(order, (o) => o.machine.setClock({ playing: true, pace: 0 }));
  await runInDurableObject(payment, (p) => p.machine.setClock({ playing: true, pace: 0 }));

  const sut: TestSut<OrderStep, OrderEvent> = {
    projectModel: evicting ? settledProjection : modelProjection,
    create: () => ({
      send: async (event, { snapshot }) => {
        const label = `${path.name} · ${labelOf(event)}`;
        if (event.type === "PAID" || event.type === "FAIL") {
          // The Payment sends these. Wait for the Order to get there.
          await until(() => viewOf(order), (v) => JSON.stringify(v.root.value) === JSON.stringify(snapshot.value));
        } else {
          expect(await command(orderId, event), label).toMatchObject({ ok: true, value: snapshot.value });
        }
        if (!evicting) return;
        const before = await viewOf(order);
        await evict(order);
        await evict(payment);
        const after = await viewOf(order);
        const seq = before.journal.at(-1)?.seq ?? 0;
        expect(after.journal.filter((e) => e.seq > seq).map((e) => e.kind), `${label} · restored`).toContain("restored");
        // Only the Payment may move the Order meanwhile.
        if (after.journal.every((e) => e.seq <= seq || e.kind === "restored")) expect(after.root, `${label} · restored`).toEqual(before.root);
      },
      read: async () => {
        if (evicting) await settle(orderId);
        return viewProjection(await viewOf(order));
      },
    }),
  };
  const { coverage } = await testPaths(orderMachine, { input, fromEvents: path.steps.map((step) => step.event), strictReplay: true, sut });
  // The runner compared the Order with the model after every step.
  assertTestCoverage(coverage, { sutComparisons: path.steps.length });

  // The path can stop while the Payment still works on a charge: let it answer, as the model says.
  const last = path.state;
  if (last.value === "payment") {
    const [answer] = shopperEvents(last).filter((e) => e.type === "PAID" || e.type === "FAIL");
    const target = answer?.type === "PAID" ? "confirmed" : "declined";
    const view = await until(() => viewOf(order), (v) => v.root.value === target);
    expect(view.root.value, `${path.name} · settles`).toBe(target);
  }

  // The Payment agrees with the Order: it charged the order's total, and only a confirmed order is paid.
  const settled = await viewOf(order);
  const expected = { confirmed: "charged", refund: "refunded", declined: "declined" }[String(settled.root.value)];
  if (expected) {
    const view = await until(() => viewOf(payment), (v) => v.root.value === expected);
    expect(view.root.value, `${path.name} · Payment`).toBe(expected);
    expect(view.root.context.amount).toBe(totalOf(settled.root.context.items as never));
    expect(view.root.context.chargeId !== null).toBe(expected !== "declined");
  }

  await record(order, observed.order);
  await record(payment, observed.payment);
  for (const view of [settled, await viewOf(payment)]) {
    expect(view.deadLetters, `${path.name} · ${view.className} dead letters`).toBe(0);
    expect(view.journal.filter((e) => e.kind === "rejected"), `${path.name} · ${view.className} rejected`).toEqual([]);
  }
}

async function record(stub: DurableObjectStub<Order | Payment>, into: { states: Set<string>; edges: Set<string> }) {
  const { machineId } = await viewOf(stub);
  const history: JournalEntry[] = await runInDurableObject(stub, (o: Order | Payment) => o.machine.history({ limit: 1000 }));
  for (const entry of history) {
    if (entry.kind !== "transition" || entry.actor !== machineId) continue;
    into.states.add(JSON.stringify(entry.to));
    if (entry.from !== null && JSON.stringify(entry.from) !== JSON.stringify(entry.to)) into.edges.add(edgeOf(entry.from, entry.event.type, entry.to));
  }
}

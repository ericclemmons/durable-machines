// Drives the real Order and Payment Durable Objects through a model path.
import { env, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { expect } from "vitest";
import type { JournalEntry, MachineView } from "durable-machines/protocol";
import type { Order, Payment } from "../src/worker/objects";
import { assertTestCoverage, testPaths, type TestSut } from "@xstate/test/paths";
import type { EventFromLogic, SnapshotFrom } from "xstate";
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
const viewProjection = (view: MachineView) => projectionOf(view.root.value, view.root.context);

/** RPC types can't carry `MachineView`'s `unknown` fields, so the stub's `view()` is typed here. */
export const viewOf = (stub: { view(): unknown }) => stub.view() as Promise<MachineView>;

/** A fresh stub on every read: a stub to an object that was aborted stays broken. */
const objects = (orderId: string) => ({
  get order() {
    return env.Order.getByName(orderId);
  },
  get payment() {
    return env.Payment.getByName(orderId);
  },
});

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

/**
 * Stop the object at once and drop its memory, as a crash would; the next call restores it
 * from storage. Not `evictDurableObject`: that waits for work in flight (such as a delivery
 * the scheduler runs) to finish first, so nothing would ever be cut off.
 */
async function evict(stub: DurableObjectStub) {
  await runInDurableObject(stub, (_object, state) => state.abort("evicted")).catch(() => {});
}

export type RunOptions = { evict: boolean };

/**
 * Run one path with `@xstate/test`. The driver sends each event to the real objects,
 * and the runner compares the Order with the model after every step. With `evict`,
 * both objects are evicted after every step, so each step starts from a restored snapshot.
 */
export async function runPath(path: Path, orderId: string, { evict: evicting }: RunOptions) {
  const stubs = objects(orderId);
  // No pacing between hops: the tests don't need to watch them travel.
  await runInDurableObject(stubs.order, (o) => o.machine.setClock({ playing: true, pace: 0 }));
  await runInDurableObject(stubs.payment, (p) => p.machine.setClock({ playing: true, pace: 0 }));

  const sut: TestSut<OrderStep, OrderEvent> = {
    projectModel: modelProjection,
    create: () => ({
      send: async (event, { snapshot }) => {
        const label = `${path.name} · ${labelOf(event)}`;
        if (event.type === "PAID" || event.type === "FAIL") {
          // The Payment sends these. Wait for the Order to get there.
          await until(() => viewOf(stubs.order), (v) => JSON.stringify(v.root.value) === JSON.stringify(snapshot.value));
        } else {
          expect(await command(orderId, event), label).toMatchObject({ ok: true, value: snapshot.value });
        }
        if (!evicting) return;
        const before = await viewOf(stubs.order);
        await evict(stubs.order);
        await evict(stubs.payment);
        const after = await viewOf(stubs.order);
        const seq = before.journal.at(-1)?.seq ?? 0;
        expect(after.journal.filter((e) => e.seq > seq).map((e) => e.kind), `${label} · restored`).toContain("restored");
        // Only the Payment may move the Order meanwhile.
        if (after.journal.every((e) => e.seq <= seq || e.kind === "restored")) expect(after.root, `${label} · restored`).toEqual(before.root);
      },
      read: async () => viewProjection(await viewOf(stubs.order)),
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
    const view = await until(() => viewOf(stubs.order), (v) => v.root.value === target);
    expect(view.root.value, `${path.name} · settles`).toBe(target);
  }

  // The Payment agrees with the Order: it charged the order's total, and only a confirmed order is paid.
  const settled = await viewOf(stubs.order);
  const expected = { confirmed: "charged", refund: "refunded", declined: "declined" }[String(settled.root.value)];
  if (expected) {
    const view = await until(() => viewOf(stubs.payment), (v) => v.root.value === expected);
    expect(view.root.value, `${path.name} · Payment`).toBe(expected);
    expect(view.root.context.amount).toBe(totalOf(settled.root.context.items as never));
    expect(view.root.context.chargeId !== null).toBe(expected !== "declined");
  }

  await record(stubs.order, observed.order);
  await record(stubs.payment, observed.payment);
  for (const view of [settled, await viewOf(stubs.payment)]) {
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

// The checkout machines as test models: the paths to run and the transitions they should cover.
//
// `@xstate/test` plans the paths: with exact event cases it walks every edge of the
// Order machine, and each path is the shortest way to an edge, then its event. The
// tests run each path against the real Order and Payment Durable Objects.
// `xstate/graph` lists every transition, so the journals can be checked against it.
import { testPaths, type TestCoverage } from "@xstate/test/paths";
import type { EventFromLogic, SnapshotFrom } from "xstate";
import { getAdjacencyMap, getAllOwnEvents, type StatePath } from "xstate/graph";
import { orderMachine } from "../src/machines/order";
import { paymentMachine } from "../src/machines/payment";
import { CATALOG, TIMEOUT, type Address, type Card } from "../src/machines/schema";

type OrderSnapshot = SnapshotFrom<typeof orderMachine>;
type OrderEvent = EventFromLogic<typeof orderMachine>;
type PaymentSnapshot = SnapshotFrom<typeof paymentMachine>;

export const MUG = CATALOG.mug!;
export const ADDRESS: Address = { street: "1 Main St", postcode: "12345" };
const BAD_ADDRESS: Address = { street: "", postcode: "1" };
/** What the stand-in provider in the Payment object says for the declined test card. */
export const DECLINED = "Card declined by the bank";
const CARDS: Card[] = ["4242", "0002", "0119"];

/**
 * The events a test can cause from each Order state. Shoppers send theirs through the
 * Worker. `PAID` and `FAIL` come from the Payment, so they're offered only while
 * the Order waits for it, and only the one its test card leads to.
 */
export function shopperEvents(snapshot: OrderSnapshot): OrderEvent[] {
  const answers: OrderEvent[] =
    snapshot.value !== "payment" ? [] : snapshot.context.card === "0002" ? [{ type: "FAIL", reason: DECLINED }] : [{ type: "PAID", chargeId: "ch_test" }];
  return [
    { type: "ADD_ITEM", item: MUG },
    { type: "EMPTY" },
    { type: "CHECKOUT" },
    ...CARDS.map((card): OrderEvent => ({ type: "SUBMIT", address: ADDRESS, card })),
    { type: "SUBMIT", address: BAD_ADDRESS, card: "4242" },
    ...answers,
    ...CARDS.map((card): OrderEvent => ({ type: "RETRY", card })),
    { type: "CANCEL" },
    { type: "REFUND" },
  ];
}

/**
 * Every event the Order machine accepts in any state. A late answer from the Payment
 * and `outbox.failed` need a fault to happen; `durable.test.ts` causes them.
 */
function orderModelEvents(snapshot: OrderSnapshot): OrderEvent[] {
  return [
    ...shopperEvents(snapshot),
    { type: "PAID", chargeId: "ch_test" },
    { type: "FAIL", reason: DECLINED },
    { type: "outbox.failed", target: "Payment/test", eventType: "payment.charge", event: {}, reason: "unreachable" },
    { type: "outbox.failed", target: "Payment/test", eventType: "payment.refund", event: {}, reason: "unreachable" },
  ];
}

/** States that differ only in the number of items, or in which notice they show, are the same state. */
const orderKey = (snapshot: OrderSnapshot) => {
  const { items, card, notice } = snapshot.context;
  return JSON.stringify([snapshot.value, items.length > 0, card, notice !== null]);
};

export const input = { orderId: "test" };

/** Payloads for each Order event. `PAID` and `FAIL` follow `shopperEvents`: only in `payment`, and only the card's answer. */
const shopperCases = {
  ADD_ITEM: [{ item: MUG }],
  EMPTY: [{}],
  CHECKOUT: [{}],
  SUBMIT: [...CARDS.map((card) => ({ address: ADDRESS, card })), { address: BAD_ADDRESS, card: "4242" as Card }],
  RETRY: CARDS.map((card) => ({ card })),
  CANCEL: [{}],
  REFUND: [{}],
  PAID: (snapshot: OrderSnapshot) => (snapshot.value === "payment" && snapshot.context.card !== "0002" ? [{ chargeId: "ch_test" }] : []),
  FAIL: (snapshot: OrderSnapshot) => (snapshot.value === "payment" && snapshot.context.card === "0002" ? [{ reason: DECLINED }] : []),
  // Needs a fault: durable.test.ts causes it.
  "outbox.failed": [],
};

export type Path = StatePath<OrderSnapshot, OrderEvent> & { name: string };

/** The name of an event in a path, with the card it uses. */
export const labelOf = (event: OrderEvent) => {
  if (event.type === "SUBMIT") return `SUBMIT(${event.address.street ? event.card : "bad address"})`;
  if (event.type === "RETRY") return `RETRY(${event.card})`;
  return event.type;
};

/** Each transition as `from -event-> to`, by state value. */
export const edgeOf = (from: unknown, type: string, to: unknown) => `${JSON.stringify(from)} -${eventName(type)}-> ${JSON.stringify(to)}`;

/** Invoke results and timers, without the generated ids in their type. */
const eventName = (type: string) => type.replace(/^(xstate\.(?:done|error)\.actor|xstate\.after)\..*$/, "$1");

/** The options every `testPaths()` run of the Order shares. */
export const orderOptions = { input, cases: shopperCases, serializeState: orderKey } as const;

/**
 * Plan the Order's paths with the model alone. Paths that are the start of a
 * longer path are dropped: the longer one checks every step of them too.
 */
export async function planOrderPaths(): Promise<{ paths: Path[]; coverage: TestCoverage }> {
  const { results, coverage } = await testPaths(orderMachine, orderOptions as never);
  const named = results.map(({ path }) => ({ ...path, name: path.steps.map((s) => labelOf(s.event)).join(" > ") }));
  const paths = named.filter(({ name }) => name && !named.some((other) => other.name.startsWith(`${name} > `)));
  return { paths: paths.toSorted((a, b) => a.name.localeCompare(b.name)), coverage };
}

type Universe = { states: Set<string>; edges: Set<string> };

function universeOf(adjacency: Record<string, { state: { value: unknown }; transitions: Record<string, { event: { type: string }; state: { value: unknown } }> }>): Universe {
  const states = new Set<string>();
  const edges = new Set<string>();
  for (const { state, transitions } of Object.values(adjacency)) {
    states.add(JSON.stringify(state.value));
    for (const t of Object.values(transitions)) {
      states.add(JSON.stringify(t.state.value));
      if (JSON.stringify(t.state.value) !== JSON.stringify(state.value)) edges.add(edgeOf(state.value, t.event.type, t.state.value));
    }
  }
  return { states, edges };
}

/** Every state and state-changing transition of the Order, and the ones a test can reach. */
export function orderUniverse() {
  const all = universeOf(getAdjacencyMap(orderMachine, { input, events: orderModelEvents, serializeState: orderKey } as never) as never);
  const reachable = universeOf(getAdjacencyMap(orderMachine, { input, events: shopperEvents, serializeState: orderKey } as never) as never);
  return { all, reachable };
}

/**
 * The Payment's events, from its own definition. `outbox.failed` needs an
 * unreachable Order, and the stand-in provider never fails a refund, so the
 * running system can't cause either.
 */
function paymentEvents(snapshot: PaymentSnapshot, runtime: boolean) {
  return (getAllOwnEvents(snapshot) as Array<{ type: string }>).flatMap((event): Array<{ type: string; [key: string]: unknown }> => {
    if (event.type === "payment.charge") return CARDS.map((card) => ({ type: event.type, orderId: "test", amount: MUG.price, card, attempt: 1 }));
    if (event.type === "payment.refund") return [{ type: event.type, orderId: "test" }];
    if (event.type.startsWith("xstate.done.actor")) return [{ ...event, output: { chargeId: "ch_test", refundId: "re_test" } }];
    if (event.type.startsWith("xstate.error.actor")) {
      if (runtime && snapshot.value === "refunding") return [];
      return [`${TIMEOUT}: no answer in time`, DECLINED].map((error) => ({ ...event, error }));
    }
    if (event.type === "outbox.failed") return runtime ? [] : [{ type: event.type, target: "Order/test", eventType: "PAID", event: {}, reason: "unreachable" }];
    return [event];
  });
}

// A timeout retries until the provider answers, so `tries` has no bound: only "tried before" counts.
const paymentKey = (snapshot: PaymentSnapshot) => JSON.stringify([snapshot.value, snapshot.context.tries > 0, snapshot.context.card, snapshot.context.reason !== null]);

/** Every state and state-changing transition of the Payment, and the ones a test can reach. */
export function paymentUniverse() {
  const of = (runtime: boolean) =>
    universeOf(
      getAdjacencyMap(paymentMachine, { input, events: (s: PaymentSnapshot) => paymentEvents(s, runtime), serializeState: paymentKey } as never) as never,
    );
  return { all: of(false), reachable: of(true) };
}

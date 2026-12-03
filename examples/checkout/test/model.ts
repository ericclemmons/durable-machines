// The checkout machines as test models: the paths to run and the transitions they should cover.
//
// `xstate/graph` walks each machine with sample events. Every transition it finds
// becomes one path: the shortest way to its source state, then its event. The
// tests run each path against the real Order and Payment Durable Objects.
import { initialTransition, transition, type EventFromLogic, type SnapshotFrom } from "xstate";
import { getAdjacencyMap, getAllOwnEvents, getShortestPaths } from "xstate/graph";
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

const input = { orderId: "test" };

const sameSnapshot = (a: OrderSnapshot, b: OrderSnapshot) => JSON.stringify([a.value, a.context]) === JSON.stringify([b.value, b.context]);

export type Step = { event: OrderEvent; state: OrderSnapshot };
export type Path = { name: string; steps: Step[] };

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

/**
 * One path per transition the shopper can cause: the shortest way to its source
 * state, then the event. Paths that are the start of a longer path are dropped:
 * the longer one checks every step of them too.
 */
export function orderPaths(): Path[] {
  const options = { input, events: shopperEvents, serializeState: orderKey };
  const shortest = new Map(getShortestPaths(orderMachine, options as never).map((p) => [orderKey(p.state), p.steps.slice(1)]));
  const adjacency = getAdjacencyMap(orderMachine, options as never);
  const candidates: Step[][] = [];
  for (const [key, { transitions }] of Object.entries(adjacency)) {
    const prefix = shortest.get(key) ?? [];
    for (const { event, state } of Object.values(transitions) as Step[]) {
      // An event the state ignores changes nothing, so there's nothing to check.
      if (sameSnapshot(adjacency[key as keyof typeof adjacency]!.state, state)) continue;
      candidates.push([...prefix, { event, state }] as Step[]);
    }
  }
  const names = candidates.map((steps) => steps.map((s) => labelOf(s.event)).join(" > "));
  const unique = [...new Set(names)];
  return unique
    .filter((name) => !unique.some((other) => other !== name && other.startsWith(`${name} > `)))
    .toSorted()
    .map((name) => ({ name, steps: replay(candidates[names.indexOf(name)]!.map((s) => s.event)) }));
}

/**
 * The model's own states for a path's events. The graph keeps one snapshot per
 * `orderKey`, which can come from a different path with the same key (one with
 * more attempts, say), so the expected states are computed again here.
 */
function replay(events: OrderEvent[]): Step[] {
  let [state] = initialTransition(orderMachine, input);
  return events.map((event) => {
    [state] = transition(orderMachine, state, event);
    return { event, state };
  });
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

const paymentKey = (snapshot: PaymentSnapshot) => JSON.stringify([snapshot.value, snapshot.context.tries, snapshot.context.card, snapshot.context.reason !== null]);

/** Every state and state-changing transition of the Payment, and the ones a test can reach. */
export function paymentUniverse() {
  const of = (runtime: boolean) =>
    universeOf(
      getAdjacencyMap(paymentMachine, { input, events: (s: PaymentSnapshot) => paymentEvents(s, runtime), serializeState: paymentKey } as never) as never,
    );
  return { all: of(false), reachable: of(true) };
}

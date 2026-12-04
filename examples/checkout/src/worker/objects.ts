import { DurableObject } from "cloudflare:workers";
import { Data, Effect, Exit } from "effect";
import type { EventFromLogic } from "xstate";
import { DurableMachine } from "durable-machines";
import type { Envelope } from "durable-machines/protocol";
import { orderMachine } from "../machines/order";
import { paymentMachine } from "../machines/payment";
import { TIMEOUT, type Card } from "../machines/schema";

/** Each hop between objects waits this long, so you can watch it travel. */
const PACE = 700;
/** How long the pretend payment provider takes to answer. */
const PROVIDER_MS = 1_200;

class CardDeclined extends Data.TaggedError("CardDeclined")<{ message: string }> {}
class ProviderTimeout extends Data.TaggedError("ProviderTimeout")<{ message: string }> {}

/**
 * A stand-in for a payment provider's API, with its test cards. Like a real provider, it keeps
 * the outcome of each idempotency key and answers a repeat with it, so a repeat never charges again.
 */
export const provider = {
  outcomes: new Map<string, Exit.Exit<string, CardDeclined>>(),

  charge(idempotencyKey: string, card: Card) {
    const { outcomes } = provider;
    return Effect.gen(function* () {
      const known = outcomes.get(idempotencyKey);
      if (known) return yield* known;
      yield* Effect.sleep(PROVIDER_MS);
      const outcome: Exit.Exit<string, CardDeclined> =
        card === "0002" ? Exit.fail(new CardDeclined({ message: "Card declined by the bank" })) : Exit.succeed(`ch_${crypto.randomUUID().slice(0, 8)}`);
      outcomes.set(idempotencyKey, outcome);
      // The flaky card is charged, but the answer is lost the first time. The retry gets the same charge.
      if (card === "0119") return yield* new ProviderTimeout({ message: `${TIMEOUT}: no answer in time` });
      return yield* outcome;
    });
  },

  refund: () => Effect.as(Effect.sleep(PROVIDER_MS), `re_${crypto.randomUUID().slice(0, 8)}`),
};

/** One per checkout. Visitors only watch it over WebSocket; commands go through the Worker. */
export class Order extends DurableObject<Env> {
  readonly machine = new DurableMachine(this, orderMachine, {
    input: (orderId) => ({ orderId }),
    // One order, one trace: every message it causes, in any object, carries the order id.
    traceId: (_event, orderId) => orderId,
    actions: { toPayment: (event) => this.machine.deliver("Payment", event.orderId, event) },
    pace: PACE,
    // A refunded order is final: its storage goes 30 days later.
    deleteWhenDone: true,
  });

  send(event: EventFromLogic<typeof orderMachine>, envelope?: Envelope) {
    return this.machine.send(event, envelope);
  }

  view() {
    return this.machine.view();
  }
}

/** One per order: charges and refunds it at the payment provider, and tells the Order how that went. */
export class Payment extends DurableObject<Env> {
  // Annotated: the actors read this.machine, which would make the type circular.
  readonly machine: DurableMachine<typeof paymentMachine> = new DurableMachine(this, paymentMachine, {
    input: (orderId) => ({ orderId }),
    operations: {
      // A durable operation per try (`chargeCard:<orderId>:<attempt>:<try>`), so a restarted
      // Payment reads its try's result back. The provider gets one key per attempt: the same on
      // every try, so a try that timed out after the money was taken isn't charged twice. An
      // attempt is a new charge, maybe with another card, so it gets its own key.
      chargeCard: {
        idempotencyKey: (input, orderId) => `chargeCard:${orderId}:${input.attempt}`,
        timeoutMs: 30_000,
        run: ({ input, idempotencyKey }) =>
          Effect.promise(() => this.machine.hold("provider", "charge card")).pipe(
            Effect.andThen(provider.charge(idempotencyKey, input.card)),
            Effect.map((chargeId) => ({ chargeId })),
          ),
      },
      refundCharge: {
        run: () =>
          Effect.promise(() => this.machine.hold("provider", "refund")).pipe(
            Effect.andThen(provider.refund()),
            Effect.map((refundId) => ({ refundId })),
          ),
      },
    },
    actions: { toOrder: ({ orderId, event }) => this.machine.deliver("Order", orderId, event) },
    pace: PACE,
  });

  send(event: EventFromLogic<typeof paymentMachine>, envelope?: Envelope) {
    return this.machine.send(event, envelope);
  }

  view() {
    return this.machine.view();
  }
}

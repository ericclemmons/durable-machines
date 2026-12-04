import { DurableObject } from "cloudflare:workers";
import { Data, Effect, Exit } from "effect";
import type { EventFromLogic } from "xstate";
import { DurableMachine } from "durable-machines";
import type { ClockSettings, Envelope } from "durable-machines/protocol";
import { orderMachine } from "../machines/order";
import { paymentMachine } from "../machines/payment";
import { TIMEOUT, type Card } from "../machines/schema";
import { Fault, type FaultMode } from "./fault";

/** Each hop between objects waits this long, so you can watch it travel. */
const PACE = 700;
/** How long the pretend payment provider takes to answer. */
const PROVIDER_MS = 1_200;

class CardDeclined extends Data.TaggedError("CardDeclined")<{ message: string }> {}
class ProviderTimeout extends Data.TaggedError("ProviderTimeout")<{ message: string }> {}
class ProviderUnavailable extends Data.TaggedError("ProviderUnavailable")<{ status: number; message: string }> {}

/**
 * A stand-in for a payment provider's API, with its test cards. Like a real provider, it keeps
 * the outcome of each idempotency key and answers a repeat with it, so a repeat never charges again.
 */
export const provider = {
  outcomes: new Map<string, Exit.Exit<string, CardDeclined>>(),
  /** Tests: keys whose next answers never come, by how many (the charge is taken, then the call hangs). */
  hang: new Map<string, number>(),
  /** Tests: how many charge calls answer 503 before one gets through. */
  unavailable: 0,
  /** Tests: how many refund calls fail before one goes through. */
  failRefunds: 0,

  /** Effects are interrupted when the attempt's `signal` aborts, so a timed-out call stops here. */
  charge(idempotencyKey: string, card: Card) {
    const { outcomes } = provider;
    return Effect.gen(function* () {
      if (provider.unavailable > 0) {
        provider.unavailable--;
        return yield* new ProviderUnavailable({ status: 503, message: "503 Service Unavailable" });
      }
      const hangs = provider.hang.get(idempotencyKey) ?? 0;
      if (hangs > 0) provider.hang.set(idempotencyKey, hangs - 1);
      const known = outcomes.get(idempotencyKey);
      if (known) return yield* hangs > 0 ? Effect.never : known;
      yield* Effect.sleep(PROVIDER_MS);
      const outcome: Exit.Exit<string, CardDeclined> =
        card === "0002" ? Exit.fail(new CardDeclined({ message: "Card declined by the bank" })) : Exit.succeed(`ch_${crypto.randomUUID().slice(0, 8)}`);
      outcomes.set(idempotencyKey, outcome);
      if (hangs > 0) return yield* Effect.never;
      // The flaky card is charged, but the answer is lost the first time. The retry gets the same charge.
      if (card === "0119") return yield* new ProviderTimeout({ message: `${TIMEOUT}: no answer in time` });
      return yield* outcome;
    });
  },

  refund: () =>
    Effect.gen(function* () {
      yield* Effect.sleep(PROVIDER_MS);
      if (provider.failRefunds > 0) {
        provider.failRefunds--;
        return yield* Effect.fail(new Error("Refund service unavailable"));
      }
      return `re_${crypto.randomUUID().slice(0, 8)}`;
    }),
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

  /** The debugger clock's speed for this object: `pace: 0` is Instant. */
  setClock(settings: ClockSettings) {
    return this.machine.setClock(settings);
  }
}

/** One per order: charges and refunds it at the payment provider, and tells the Order how that went. */
export class Payment extends DurableObject<Env> {
  // Annotated: the actors read this.machine, which would make the type circular.
  readonly machine: DurableMachine<typeof paymentMachine> = new DurableMachine(this, paymentMachine, {
    input: (orderId) => ({ orderId }),
    operations: {
      // A durable operation per try (`chargeCard:<orderId>:<epoch>:<attempt>:<try>`), so a restarted
      // Payment reads its try's result back. The provider gets one key per attempt: the same on
      // every try, so a try that timed out after the money was taken isn't charged twice. An
      // attempt is a new charge, maybe with another card, so it gets its own key.
      chargeCard: {
        // `epoch` is new after a reset, which starts the attempts at 1 again.
        idempotencyKey: (input, orderId, { epoch }) => `chargeCard:${orderId}:${epoch}:${input.attempt}`,
        // Not counting the clock: `hold` stops the timeout while the debugger holds the hop.
        timeoutMs: 5_000,
        run: ({ input, idempotencyKey, hold }) =>
          Effect.promise(() => hold("provider", "charge card")).pipe(
            Effect.andThen(provider.charge(idempotencyKey, input.card)),
            Effect.map((chargeId) => ({ chargeId })),
          ),
      },
      // One refund per charge: every try of it (`input.try`) uses the same key.
      refundCharge: {
        idempotencyKey: (input) => `refundCharge:${input.chargeId}`,
        timeoutMs: 5_000,
        run: ({ hold }) =>
          Effect.promise(() => hold("provider", "refund")).pipe(
            Effect.andThen(provider.refund()),
            Effect.map((refundId) => ({ refundId })),
          ),
      },
    },
    actions: { toOrder: ({ orderId, event }) => this.machine.deliver("Order", orderId, event) },
    pace: PACE,
  });

  /** Set from the page, so you can watch the Order's outbox retry, back off and give up. */
  readonly fault = new Fault();

  async send(event: EventFromLogic<typeof paymentMachine>, envelope?: Envelope) {
    this.fault.check();
    return this.machine.send(event, envelope);
  }

  view() {
    return this.machine.view();
  }

  setClock(settings: ClockSettings) {
    return this.machine.setClock(settings);
  }

  /** Fail every `send` for `seconds` with the runtime's overloaded or retryable error. `null` ends it. */
  setFault(mode: FaultMode | null, seconds: number) {
    this.fault.set(mode, seconds);
    return this.fault.active;
  }
}

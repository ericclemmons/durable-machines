import { Schema } from "effect";
import { createAsyncLogic, setup } from "xstate";
import { standardSchemaValidator } from "xstate/validation";
import { Card, DECLINED_ERROR, MAX_TRIES, OutboxFailed, RETRY_MAX_MS, RETRY_MS, std } from "./schema";

const PaymentContext = Schema.Struct({
  orderId: Schema.String,
  amount: Schema.Number,
  card: Schema.NullOr(Card),
  /** Which of the Order's attempts this is. */
  attempt: Schema.Number,
  /** Provider calls for this attempt so far, less one: each is a try (operation) of the one charge. */
  tries: Schema.Number,
  chargeId: Schema.NullOr(Schema.String),
  /** Refund calls so far; each is a try of the one refund. Optional: older Payments don't have it. */
  refunds: Schema.optional(Schema.Number),
  reason: Schema.NullOr(Schema.String),
});
type PaymentContext = typeof PaymentContext.Type;

/** `try` counts provider calls within this attempt: each try is its own durable operation. */
type ChargeInput = { orderId: string; amount: number; card: Card; attempt: number; try: number };

/** Charges a card at the payment provider. The Payment Durable Object provides the real call. */
export const chargeCard = createAsyncLogic<{ chargeId: string }, ChargeInput>({
  run: async () => {
    throw new Error("chargeCard is provided by the Payment Durable Object");
  },
});

/** Refunds a charge at the payment provider. Provided by the Payment Durable Object. */
export const refundCharge = createAsyncLogic<{ refundId: string }, { chargeId: string; try: number }>({
  run: async () => {
    throw new Error("refundCharge is provided by the Payment Durable Object");
  },
});

// The conditions, named so the diagram's labels read as the decision they make.
/**
 * Only the provider's decline says the card wasn't charged. Anything else (a timeout, a 5xx, a
 * network error, attempts cut off by evictions) leaves it unknown, and only asking again with
 * the same idempotency key finds out. Ending those in `declined` would let the Order's next
 * attempt charge the card again under a new key.
 */
const isDeclined = (error: unknown) => (error as { name?: unknown } | null)?.name === DECLINED_ERROR;
/** Asked `MAX_TRIES` times with no answer: stop asking on a timer, and say so. */
const outOfTries = (context: PaymentContext) => context.tries + 1 >= MAX_TRIES;

const chargeInput = (context: PaymentContext): ChargeInput => ({
  orderId: context.orderId,
  amount: context.amount,
  card: context.card ?? "4242",
  attempt: context.attempt,
  try: context.tries,
});

const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * One per order: takes the money for it. The Order asks with `payment.charge`; the
 * Payment calls the provider, retries it after a timeout, and answers the Order
 * with `PAID` or `FAIL`. After the order is refunded, it gives the money back.
 */
export const paymentMachine = setup({
  validator: standardSchemaValidator(),
  actors: { chargeCard, refundCharge },
  actions: {
    toOrder: (_message: {
      orderId: string;
      event: { type: "PAID"; chargeId: string } | { type: "FAIL"; reason: string } | { type: "payment.pending"; reason: string };
    }) => {},
  },
  delays: {
    /** 2 s, 4 s, 8 s… up to 5 minutes. */
    backoff: ({ context }) => Math.min(RETRY_MS * 2 ** context.tries, RETRY_MAX_MS),
  },
  schemas: {
    input: std(Schema.Struct({ orderId: Schema.String })),
    context: std(PaymentContext),
    events: {
      "payment.charge": std(Schema.Struct({ orderId: Schema.String, amount: Schema.Number, card: Card, attempt: Schema.Number })),
      "payment.refund": std(Schema.Struct({ orderId: Schema.String })),
      "payment.check": std(Schema.Struct({ orderId: Schema.String })),
      "outbox.failed": std(OutboxFailed),
    },
  },
}).createMachine({
  id: "payment",
  version: "1",
  context: ({ input }) => ({ orderId: input.orderId, amount: 0, card: null, attempt: 0, tries: 0, chargeId: null, reason: null }),
  initial: "idle",
  states: {
    idle: {
      description: "Nothing charged yet",
      on: {
        "payment.charge": ({ context, event }) => ({
          target: "charging",
          context: { ...context, amount: event.amount, card: event.card, attempt: event.attempt, tries: 0, reason: null },
        }),
      },
    },
    charging: {
      description: "Calling the payment provider",
      invoke: {
        src: "chargeCard",
        input: ({ context }) => chargeInput(context),
        onDone: ({ context, event, actions }, enq) => {
          enq(actions.toOrder, { orderId: context.orderId, event: { type: "PAID", chargeId: event.output.chargeId } });
          return { target: "charged", context: { ...context, chargeId: event.output.chargeId } };
        },
        onError: ({ context, event, actions }, enq) => {
          const reason = reasonOf(event.error);
          if (isDeclined(event.error)) {
            enq(actions.toOrder, { orderId: context.orderId, event: { type: "FAIL", reason } });
            return { target: "declined", context: { ...context, reason } };
          }
          if (outOfTries(context)) {
            enq(actions.toOrder, { orderId: context.orderId, event: { type: "payment.pending", reason } });
            return { target: "unconfirmed", context: { ...context, reason } };
          }
          return { target: "retrying", context: { ...context, reason } };
        },
      },
    },
    retrying: {
      description: `No answer from the provider: ask again with the same idempotency key, after ${RETRY_MS / 1000}s, then twice as long each time`,
      after: {
        backoff: ({ context }) => ({ target: "charging", context: { ...context, tries: context.tries + 1 } }),
      },
    },
    unconfirmed: {
      description: `No answer after ${MAX_TRIES} tries. The card may be charged: ask again (same key) when the Order says to, never decline`,
      on: {
        "payment.check": ({ context }) => ({ target: "charging", context: { ...context, tries: context.tries + 1 } }),
      },
    },
    declined: {
      description: "Declined. The Order can try another card",
      on: {
        "payment.charge": ({ context, event }) => ({
          target: "charging",
          context: { ...context, amount: event.amount, card: event.card, attempt: event.attempt, tries: 0, reason: null },
        }),
      },
    },
    charged: {
      description: "The money is taken",
      on: { "payment.refund": ({ context }) => ({ target: "refunding", context: { ...context, refunds: (context.refunds ?? 0) + 1 } }) },
    },
    refunding: {
      description: "Asking the provider to give the money back",
      invoke: {
        src: "refundCharge",
        // Each refund call is a new try (operation) of the one refund (idempotency key).
        input: ({ context }) => ({ chargeId: context.chargeId ?? "", try: context.refunds ?? 0 }),
        onDone: { target: "refunded" },
        onError: ({ context, event }) => ({ target: "charged", context: { ...context, reason: reasonOf(event.error) } }),
      },
    },
    refunded: { type: "final", description: "The money is back on the card" },
  },
  on: {
    "outbox.failed": ({ context, event }) => ({ context: { ...context, reason: `Couldn't reach ${event.target}: ${event.reason}` } }),
  },
});

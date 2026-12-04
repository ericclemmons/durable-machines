import { Schema } from "effect";
import { setup } from "xstate";
import { standardSchemaValidator } from "xstate/validation";
import { Address, Card, Item, OutboxFailed, std } from "./schema";

const OrderContext = Schema.Struct({
  orderId: Schema.String,
  items: Schema.Array(Item),
  address: Schema.NullOr(Address),
  card: Schema.NullOr(Card),
  /** How many times this order asked the Payment to charge it. */
  attempts: Schema.Number,
  chargeId: Schema.NullOr(Schema.String),
  /** Why the last request was refused, or why the payment failed, for the shopper. */
  notice: Schema.NullOr(Schema.String),
});
type OrderContext = typeof OrderContext.Type;

/** Messages an Order sends its Payment. Delivered through the durable outbox. */
export type ToPayment =
  | { type: "payment.charge"; orderId: string; amount: number; card: Card; attempt: number }
  | { type: "payment.refund"; orderId: string }
  | { type: "payment.check"; orderId: string };

export const totalOf = (items: ReadonlyArray<Item>) => items.reduce((sum, item) => sum + item.price, 0);

// The conditions, named so the diagram's labels read as the decision they make.
const hasItems = (context: OrderContext) => context.items.length > 0;
const isValidAddress = (address: Address) => address.street.trim().length > 0 && /^\d{5}$/.test(address.postcode.trim());

/**
 * One checkout, the machine from the stately.ai home page. Add items, check out,
 * give an address, and pay. The Payment answers `PAID` or `FAIL`; a declined
 * payment can be retried with another card or cancelled back to the cart, and
 * a confirmed order can still be refunded. A charge whose delivery failed is
 * declined, but if the Payment took it after all, its `PAID` still confirms the order.
 * When the provider doesn't answer, the Payment keeps asking; after a while it says so
 * (`payment.pending`), and the shopper can have it check again.
 */
export const orderMachine = setup({
  validator: standardSchemaValidator(),
  actions: {
    toPayment: (_event: ToPayment) => {},
  },
  schemas: {
    input: std(Schema.Struct({ orderId: Schema.String })),
    context: std(OrderContext),
    events: {
      ADD_ITEM: std(Schema.Struct({ item: Item })),
      EMPTY: std(Schema.Struct({})),
      CHECKOUT: std(Schema.Struct({})),
      SUBMIT: std(Schema.Struct({ address: Address, card: Card })),
      PAID: std(Schema.Struct({ chargeId: Schema.String })),
      FAIL: std(Schema.Struct({ reason: Schema.String })),
      RETRY: std(Schema.Struct({ card: Card })),
      CANCEL: std(Schema.Struct({})),
      REFUND: std(Schema.Struct({})),
      CHECK_AGAIN: std(Schema.Struct({})),
      "payment.pending": std(Schema.Struct({ reason: Schema.String })),
      "outbox.failed": std(OutboxFailed),
    },
  },
}).createMachine({
  id: "order",
  version: "1",
  context: ({ input }) => ({ orderId: input.orderId, items: [], address: null, card: null, attempts: 0, chargeId: null, notice: null }),
  initial: "idle",
  states: {
    idle: {
      description: "An empty cart",
      on: {
        ADD_ITEM: ({ context, event }) => ({ target: "cart", context: { ...context, items: [event.item], notice: null } }),
      },
    },
    cart: {
      description: "Items in the cart",
      on: {
        ADD_ITEM: ({ context, event }) => ({ context: { ...context, items: [...context.items, event.item], notice: null } }),
        EMPTY: ({ context }) => ({ target: "idle", context: { ...context, items: [], notice: null } }),
        CHECKOUT: ({ context }) => {
          if (hasItems(context)) return { target: "address", context: { ...context, notice: null } };
          return { context: { ...context, notice: "Your cart is empty" } };
        },
      },
    },
    address: {
      description: "Waiting for a shipping address and a card",
      on: {
        SUBMIT: ({ context, event }) => {
          if (isValidAddress(event.address)) {
            return { target: "payment", context: { ...context, address: event.address, card: event.card, attempts: context.attempts + 1, notice: null } };
          }
          return { context: { ...context, notice: "Enter a street and a 5-digit postcode" } };
        },
      },
    },
    payment: {
      description: "The Payment is charging the card",
      entry: ({ context, actions }, enq) =>
        enq(actions.toPayment, {
          type: "payment.charge",
          orderId: context.orderId,
          amount: totalOf(context.items),
          card: context.card ?? "4242",
          attempt: context.attempts,
        }),
      on: {
        PAID: ({ context, event }) => ({ target: "confirmed", context: { ...context, chargeId: event.chargeId, notice: null } }),
        FAIL: ({ context, event }) => ({ target: "declined", context: { ...context, notice: event.reason } }),
        "payment.pending": ({ context, event }) => ({ target: "unconfirmed", context: { ...context, notice: `No answer from the payment provider yet: ${event.reason}` } }),
        // The charge couldn't be delivered: treat it as declined, so the shopper can retry.
        "outbox.failed": ({ context, event }) =>
          event.eventType === "payment.charge"
            ? { target: "declined", context: { ...context, notice: `Couldn't reach the payment service: ${event.reason}` } }
            : { context: { ...context, notice: `Couldn't reach ${event.target}: ${event.reason}` } },
      },
    },
    unconfirmed: {
      description: "The card may be charged, but the provider hasn't said. Not declined: a new card could pay twice",
      on: {
        PAID: ({ context, event }) => ({ target: "confirmed", context: { ...context, chargeId: event.chargeId, notice: null } }),
        FAIL: ({ context, event }) => ({ target: "declined", context: { ...context, notice: event.reason } }),
        // Stay here: the Payment answers with PAID, FAIL or another `payment.pending`.
        CHECK_AGAIN: ({ context, actions }, enq) => {
          enq(actions.toPayment, { type: "payment.check", orderId: context.orderId });
          return { context: { ...context, notice: "Asking the payment provider again" } };
        },
        "payment.pending": ({ context, event }) => ({ context: { ...context, notice: `No answer from the payment provider yet: ${event.reason}` } }),
      },
    },
    declined: {
      description: "The card was declined: try another, or go back to the cart",
      on: {
        // A failed delivery isn't proof the Payment didn't get the charge. If it did, its answer still wins.
        PAID: ({ context, event }) => ({ target: "confirmed", context: { ...context, chargeId: event.chargeId, notice: null } }),
        RETRY: ({ context, event }) => ({ target: "payment", context: { ...context, card: event.card, attempts: context.attempts + 1, notice: null } }),
        CANCEL: ({ context }) => ({ target: "cart", context: { ...context, notice: null } }),
      },
    },
    confirmed: {
      description: "Paid. It can still be refunded",
      on: { REFUND: { target: "refund" } },
    },
    refund: {
      type: "final",
      description: "Refunded: the Payment gives the money back",
      entry: ({ context, actions }, enq) => enq(actions.toPayment, { type: "payment.refund", orderId: context.orderId }),
    },
  },
  on: {
    // Anywhere else, a failed delivery is late news: the Order has moved on, so only say so.
    "outbox.failed": ({ context, event }) => ({ context: { ...context, notice: `Couldn't reach ${event.target}: ${event.reason}` } }),
  },
});

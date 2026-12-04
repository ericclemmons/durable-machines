import { Schema } from "effect";

export const std = Schema.toStandardSchemaV1;

export const Item = Schema.Struct({ sku: Schema.String, name: Schema.String, price: Schema.Number });
export type Item = typeof Item.Type;

/** What the shop sells. The Worker looks prices up here, so a client can't set its own. */
export const CATALOG: Readonly<Record<string, Item>> = {
  sticker: { sku: "sticker", name: "Sticker pack", price: 4 },
  mug: { sku: "mug", name: "Mug", price: 12 },
  shirt: { sku: "shirt", name: "T-shirt", price: 25 },
};

/** Checked by the machine's `SUBMIT` condition, not by the schema, so a bad address is a decision the diagram shows. */
export const Address = Schema.Struct({ street: Schema.String, postcode: Schema.String });
export type Address = typeof Address.Type;

/**
 * Test cards, by their last four digits, like a payment provider's:
 * `4242` is charged, `0002` is declined, and `0119` times out once before it's charged.
 */
export const Card = Schema.Literals(["4242", "0002", "0119"]);
export type Card = typeof Card.Type;

/** What an Order keeps. The app decodes it from the Order's view. */
export const OrderContext = Schema.Struct({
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
export type OrderContext = typeof OrderContext.Type;

/** Sent back into a machine when one of its outbox messages can't be delivered. */
export const OutboxFailed = Schema.Struct({
  target: Schema.String,
  eventType: Schema.String,
  event: Schema.Unknown,
  reason: Schema.String,
});

/** What the payment provider's errors say. A timeout is worth retrying; a decline isn't. */
export const TIMEOUT = "provider_timeout";
/** The provider's error for a card it refused: the only answer that means "not charged". */
export const DECLINED_ERROR = "CardDeclined";
/** How long the Payment waits before it asks the provider again. It doubles each time, up to `RETRY_MAX_MS`. */
export const RETRY_MS = 2_000;
export const RETRY_MAX_MS = 5 * 60_000;
/** Times the Payment asks without an answer before it tells the Order it can't confirm the charge yet. */
export const MAX_TRIES = 8;

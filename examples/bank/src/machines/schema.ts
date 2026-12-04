import { Schema } from "effect";

export const std = Schema.toStandardSchemaV1;

/** Whole dollars. Keeps the demo's numbers readable. */
export const Amount = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }));

export const Entry = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literals(["deposit", "withdrawal", "sent", "received"]),
  amount: Schema.Number,
  counterparty: Schema.NullOr(Schema.String),
  status: Schema.Literals(["done", "pending", "refunded"]),
  at: Schema.Number,
});
export type Entry = typeof Entry.Type;

/** What an account keeps. The app decodes it from the account's view. */
export const AccountContext = Schema.Struct({
  accountId: Schema.String,
  balance: Schema.Number,
  /** Money set aside for transfers that haven't settled, by transfer id. */
  holds: Schema.Record(Schema.String, Schema.Number),
  ledger: Schema.Array(Entry),
  /** Why the last request was refused, for the owner. */
  notice: Schema.NullOr(Schema.String),
});
export type AccountContext = typeof AccountContext.Type;

export const Waiting = Schema.Struct({ transferId: Schema.String, amount: Schema.Number });

export const BankContext = Schema.Struct({
  /** Transfers waiting to clear, oldest first. The first one is clearing. */
  queue: Schema.Array(Waiting),
  /** Accounts that visited, newest first, so visitors can pay each other. */
  accounts: Schema.Array(Schema.String),
  completed: Schema.Number,
  refunded: Schema.Number,
  volume: Schema.Number,
});
export type BankContext = typeof BankContext.Type;

/** Sent back into a machine when one of its outbox messages can't be delivered. */
export const OutboxFailed = Schema.Struct({
  target: Schema.String,
  eventType: Schema.String,
  event: Schema.Unknown,
  reason: Schema.String,
});

/** Transfers at or above this amount wait for review before they clear. */
export const REVIEW_THRESHOLD = 100;
/** How long a transfer waits in review before it's approved automatically. */
export const REVIEW_MS = 12_000;
/** How long the Bank takes to clear one transfer. It clears one at a time. */
export const CLEARING_MS = 2_500;

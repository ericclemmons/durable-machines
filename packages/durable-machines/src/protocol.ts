// What a DurableMachine syncs to clients. Client-safe: no Worker or XState runtime imports.
//
// On connect a client gets one MachineView (definitions + current snapshots).
// After that it only receives MachineCommit frames: the events that were
// processed and the snapshots of the actors they changed.

import { Schema } from "effect";
import type { Mutable } from "effect/Types";

// The view, journal and frame types are derived from schemas, so a client can decode what
// arrives over the WebSocket or from an RPC call instead of casting it.

export const AnyEvent = Schema.StructWithRest(Schema.Struct({ type: Schema.String }), [Schema.Record(Schema.String, Schema.Unknown)]);
export type AnyEvent = typeof AnyEvent.Type;

/** An RFC 6902 JSON Patch. */
export const JsonPatch = Schema.mutable(
  Schema.Array(Schema.Struct({ op: Schema.Literals(["add", "remove", "replace"]), path: Schema.String, value: Schema.optionalKey(Schema.Unknown) })),
);
export type JsonPatch = typeof JsonPatch.Type;

export const JournalEntry = Schema.Struct({
  seq: Schema.Number,
  at: Schema.Number,
  /** Actor inside this Durable Object: the root machine id, or a child id. */
  actor: Schema.String,
  /**
   * `sent`: a message the transition just before it queued in the outbox.
   * `delivered`: only in entries written before messages were journaled as `sent`.
   */
  kind: Schema.Literals(["transition", "restored", "unhandled", "rejected", "duplicate", "sent", "delivered", "retrying", "dead-letter"]),
  event: AnyEvent,
  from: Schema.Unknown,
  to: Schema.Unknown,
  /** Who sent the event: a child id, another Durable Object, or `external`. */
  source: Schema.String,
  /** For outbox entries: the receiving Durable Object (`Class/name`). */
  target: Schema.optionalKey(Schema.String),
  detail: Schema.optionalKey(Schema.String),
  /**
   * For transitions: the top-level context keys the transition changed, with their old and new
   * values (a missing side means the key wasn't there). Clients rebuild past contexts from these.
   * Absent in entries written before it existed.
   */
  changes: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.Struct({ before: Schema.optionalKey(Schema.Unknown), after: Schema.optionalKey(Schema.Unknown) })),
  ),
  /**
   * The cross-object message this entry is about: on `sent`, the id of the message queued;
   * on the receiver, the id of the message that caused it. Same id on both sides.
   */
  messageId: Schema.optionalKey(Schema.String),
  /** The trace this entry belongs to: the id of the event that started the chain, carried by every message it causes. */
  traceId: Schema.optionalKey(Schema.String),
  /** On `sent`: the `seq` of the transition whose action queued the message. */
  cause: Schema.optionalKey(Schema.Number),
  /**
   * The RFC 6902 patch from the object's state after this entry back to the state before it.
   * Kept in the server's journal for `history.at(seq)`; clients don't get it.
   */
  undo: Schema.optionalKey(JsonPatch),
});
/** Mutable: the object numbers and links its entries before it saves them. */
export type JournalEntry = Mutable<typeof JournalEntry.Type>;

export const ActorView = Schema.Struct({
  id: Schema.String,
  src: Schema.String,
  value: Schema.Unknown,
  status: Schema.String,
  context: Schema.Record(Schema.String, Schema.Unknown),
});
export type ActorView = typeof ActorView.Type;

/** An object as it was right after journal entry `seq`. `root` is null before the object was created. */
export const ObjectState = Schema.Struct({ seq: Schema.Number, root: Schema.NullOr(ActorView), children: Schema.mutable(Schema.Array(ActorView)) });
export type ObjectState = typeof ObjectState.Type;

export const OutboxItem = Schema.Struct({ id: Schema.String, to: Schema.String, event: AnyEvent, due: Schema.Number, attempts: Schema.Number });
export type OutboxItem = typeof OutboxItem.Type;

export const MachineView = Schema.Struct({
  name: Schema.String,
  className: Schema.String,
  machineId: Schema.String,
  /** XState v6 JSON definitions, keyed by machine id / actor src. Sent once, on connect. */
  definitions: Schema.Record(Schema.String, Schema.Unknown),
  root: ActorView,
  children: Schema.mutable(Schema.Array(ActorView)),
  journal: Schema.mutable(Schema.Array(JournalEntry)),
  outbox: Schema.mutable(Schema.Array(OutboxItem)),
  deadLetters: Schema.Number,
});
export type MachineView = typeof MachineView.Type;

export const MachineCommit = Schema.Struct({
  type: Schema.Literal("xstate.commit"),
  /** New journal entries since the last frame: the events, in order. */
  entries: Schema.mutable(Schema.Array(JournalEntry)),
  /** Actors whose snapshot changed. */
  actors: Schema.mutable(Schema.Array(ActorView)),
  /** Child actors that stopped and were removed. */
  removed: Schema.mutable(Schema.Array(Schema.String)),
  outbox: Schema.mutable(Schema.Array(OutboxItem)),
  deadLetters: Schema.Number,
});
export type MachineCommit = typeof MachineCommit.Type;

/** Pages back through the whole journal: entries before `before` (a `seq`), oldest first. */
export type HistoryRequest = { before?: number; limit?: number };

/** Sent after a reset, and when an object made with `createdBy` is created: the client replaces its view. */
export const MachineReset = Schema.Struct({ type: Schema.Literal("xstate.reset"), view: MachineView });
export type MachineReset = typeof MachineReset.Type;

/** What `send` answers. A schema, so a client can decode the RPC result instead of casting it. */
export const SendResult = Schema.Union([
  Schema.Struct({ ok: Schema.Literal(true), value: Schema.Unknown, duplicate: Schema.optionalKey(Schema.Boolean) }),
  Schema.Struct({ ok: Schema.Literal(false), error: Schema.String }),
]);
export type SendResult = typeof SendResult.Type;

/** A hop waiting for the debugger clock. `token` is what the owner needs to resume it. */
export type ParkRequest = {
  owner: string;
  token: string;
  /** Where the hop goes and what it carries, for the UI. */
  to: string;
  eventType: string;
};
export type Parked = ParkRequest & { at: number };
export type ParkResult = { parked: boolean; pace: number };
export type ClockSettings = { playing: boolean; pace: number };
export type ClockState = ClockSettings & { parked: Parked[] };
export type ClockFrame = { type: "clock"; state: ClockState };

/**
 * Metadata the outbox attaches to every cross-object message. `traceId` is passed on from
 * the event that caused the message; messages sent before it existed don't have one.
 */
export type Envelope = { messageId: string; from: string; traceId?: string };

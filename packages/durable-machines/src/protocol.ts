// What a DurableMachine syncs to clients. Client-safe: no Worker or XState runtime imports.
//
// On connect a client gets one MachineView (definitions + current snapshots).
// After that it only receives MachineCommit frames: the events that were
// processed and the snapshots of the actors they changed.

import { Schema } from "effect";

export type AnyEvent = { type: string; [key: string]: unknown };

export type JournalEntry = {
  seq: number;
  at: number;
  /** Actor inside this Durable Object: the root machine id, or a child id. */
  actor: string;
  /**
   * `sent`: a message the transition just before it queued in the outbox.
   * `delivered`: only in entries written before messages were journaled as `sent`.
   */
  kind: "transition" | "restored" | "unhandled" | "rejected" | "duplicate" | "sent" | "delivered" | "retrying" | "dead-letter";
  event: AnyEvent;
  from: unknown;
  to: unknown;
  /** Who sent the event: a child id, another Durable Object, or `external`. */
  source: string;
  /** For outbox entries: the receiving Durable Object (`Class/name`). */
  target?: string;
  detail?: string;
  /**
   * For transitions: the top-level context keys the transition changed, with their old and new
   * values (a missing side means the key wasn't there). Clients rebuild past contexts from these.
   * Absent in entries written before it existed.
   */
  changes?: Record<string, { before?: unknown; after?: unknown }>;
};

export type ActorView = {
  id: string;
  src: string;
  value: unknown;
  status: string;
  context: Record<string, unknown>;
};

export type OutboxItem = { id: string; to: string; event: AnyEvent; due: number; attempts: number };

export type MachineView = {
  name: string;
  className: string;
  machineId: string;
  /** XState v6 JSON definitions, keyed by machine id / actor src. Sent once, on connect. */
  definitions: Record<string, unknown>;
  root: ActorView;
  children: ActorView[];
  journal: JournalEntry[];
  outbox: OutboxItem[];
  deadLetters: number;
};

export type MachineCommit = {
  type: "xstate.commit";
  /** New journal entries since the last frame: the events, in order. */
  entries: JournalEntry[];
  /** Actors whose snapshot changed. */
  actors: ActorView[];
  /** Child actors that stopped and were removed. */
  removed: string[];
  outbox: OutboxItem[];
  deadLetters: number;
};

/** Pages back through the whole journal: entries before `before` (a `seq`), oldest first. */
export type HistoryRequest = { before?: number; limit?: number };

/** Sent after a reset, and when an object made with `createdBy` is created: the client replaces its view. */
export type MachineReset = { type: "xstate.reset"; view: MachineView };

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

/** Metadata the outbox attaches to every cross-object message. */
export type Envelope = { messageId: string; from: string };

import { useAgent } from "agents/react";
import { useCallback, useEffect, useSyncExternalStore } from "react";
import { Schema } from "effect";
import {
  JournalEntry,
  MachineCommit,
  MachineReset,
  MachineView,
  ObjectState,
  SendResult,
  type AnyEvent,
  type ClockFrame,
  type ClockState,
} from "durable-machines/protocol";
import { formatValue } from "./graph";

const decodeSendResult = Schema.decodeUnknownSync(SendResult);
const decodeState = Schema.decodeUnknownSync(Schema.NullOr(ObjectState));
const decodeEntries = Schema.decodeUnknownSync(Schema.Array(JournalEntry));
const decodeView = Schema.decodeUnknownSync(MachineView);
const decodeFrame = Schema.decodeUnknownSync(Schema.Union([MachineCommit, MachineReset]));

/** An object from before a callable existed answers that it has no such method. */
const isMissingMethod = (error: unknown, method: string) =>
  error instanceof Error && (error.message === `Method ${method} does not exist` || error.message === `Method ${method} is not callable`);

// Every connected Durable Object's live view, keyed by "Class/name", so the
// events panel and system map can read all of them.
//
// A view arrives once, on connect. After that the object only sends
// `xstate.commit` frames (events + changed snapshots), which are applied here.
const views = new Map<string, MachineView>();
const senders = new Map<string, (event: AnyEvent) => Promise<SendResult>>();
const callers = new Map<string, (method: string, args: unknown[]) => Promise<unknown>>();
const connected = new Set<string>();
const listeners = new Set<() => void>();
const frames = { count: 0, bytes: 0 };
let version = 0;

const emit = () => {
  version++;
  for (const l of listeners) l();
};

const JOURNAL_LIMIT = 150;
// Entries loaded with `history()` per object, kept on top of the limit.
const older = new Map<string, number>();

// The order journal entries reached this page, across every object. Many entries share a
// millisecond, so comparing objects by this is closer to what happened than `at`.
const arrival = new Map<string, number>();
let arrivals = 0;
/** When this page received an object's journal entry, as a running count; undefined if it came with the first view. */
export const arrivalOf = (key: string, seq: number) => arrival.get(`${key}#${seq}`);
const forgetArrivals = (key: string) => {
  for (const k of arrival.keys()) if (k.startsWith(`${key}#`)) arrival.delete(k);
};

// What each object looked like right after a journal entry. The object rebuilds it on the
// server (`history.at(seq)`, the `at` callable) from its newest state and the entries' undo
// patches, so it works for entries from before the page loaded, and after a reload.
// Answers are cached: an entry's state never changes. null: asked, or the object can't rebuild it.
// "absent": the object didn't exist yet (seq 0, before its first entry).
export type Snapshot = Pick<MachineView, "root" | "children">;
const states = new Map<string, Snapshot | "absent" | null>();
const STATE_LIMIT = 3000;

function forgetStates(key: string) {
  for (const k of states.keys()) if (k.startsWith(`${key}#`)) states.delete(k);
}

/**
 * The object right after entry `seq`, if known yet. The newest entry's is the live view.
 * Anything else is asked for once; the views update when it arrives.
 */
export function snapshotAfter(key: string, seq: number): Snapshot | undefined {
  const view = views.get(key);
  if (view && view.journal.at(-1)?.seq === seq) return { root: view.root, children: view.children };
  const k = `${key}#${seq}`;
  if (states.has(k)) {
    const known = states.get(k);
    return known === "absent" ? undefined : (known ?? undefined);
  }
  if (!callers.has(key)) return undefined;
  states.set(k, null);
  const [oldest] = states.keys();
  if (states.size > STATE_LIMIT && oldest !== undefined) states.delete(oldest);
  callOn(key, "at", [seq])
    .then((answer) => {
      const state = decodeState(answer);
      if (!state || !states.has(k)) return;
      states.set(k, state.root ? { root: state.root, children: state.children } : "absent");
      emit();
    })
    .catch((error: unknown) => {
      // An object without `at` (an older version) keeps the journal's rebuilt state.
      if (!isMissingMethod(error, "at")) console.warn(`${key}: couldn't load the state after entry ${seq}`, error);
    });
  return undefined;
}

/**
 * The object just before entry `seq`: right after the one before it. "not-created" when it
 * didn't exist yet, so the first entry diffs against nothing.
 */
export function snapshotBefore(key: string, seq: number): Snapshot | "not-created" | undefined {
  if (seq < 1) return undefined;
  const snapshot = snapshotAfter(key, seq - 1);
  return states.get(`${key}#${seq - 1}`) === "absent" ? "not-created" : snapshot;
}

/** Old journals have `delivered` where new ones have `sent`: the inspector reads both as `sent`. */
const normalize = (entries: ReadonlyArray<JournalEntry>): JournalEntry[] => entries.map((e) => (e.kind === "delivered" ? { ...e, kind: "sent" } : e));

const normalizeView = (view: MachineView): MachineView => ({ ...view, journal: normalize(view.journal) });

/** A commit's entries the view doesn't have yet. A commit can race the full view on (re)connect. */
function fresh(view: MachineView, frame: MachineCommit) {
  const seen = new Set(view.journal.map((e) => e.seq));
  return normalize(frame.entries.filter((e) => !seen.has(e.seq)));
}

function apply(key: string, view: MachineView, frame: MachineCommit, entries: JournalEntry[]): MachineView {
  const byId = new Map([view.root, ...view.children].map((a) => [a.id, a]));
  for (const actor of frame.actors) byId.set(actor.id, actor);
  for (const id of frame.removed) byId.delete(id);
  const root = byId.get(view.machineId) ?? view.root;
  byId.delete(view.machineId);
  return {
    ...view,
    root,
    children: [...byId.values()],
    journal: [...view.journal, ...entries].slice(-(JOURNAL_LIMIT + (older.get(key) ?? 0))),
    outbox: frame.outbox,
    deadLetters: frame.deadLetters,
  };
}

// The journal lives in DevTools: one console line per entry. Internal `xstate.*`
// events use console.debug, so they only show at the "Verbose" level.
const KIND_STYLE: Record<JournalEntry["kind"], string> = {
  transition: "color:#fdba74",
  restored: "color:#fcd34d",
  unhandled: "color:#71717a",
  rejected: "color:#f87171",
  sent: "color:#7dd3fc",
  delivered: "color:#7dd3fc",
  duplicate: "color:#c4b5fd",
  retrying: "color:#fbbf24",
  "dead-letter": "color:#ef4444;font-weight:bold",
};

function logEntries(key: string, rootId: string, entries: ReadonlyArray<JournalEntry>) {
  for (const e of entries) {
    const internal = (e.event.type.startsWith("xstate.") && e.kind !== "restored") || e.kind === "unhandled";
    // A rejected event is the machine's schema doing its job, not a page error.
    const method =
      e.kind === "dead-letter" ? console.error : e.kind === "retrying" || e.kind === "rejected" ? console.warn : internal ? console.debug : console.log;
    const actor = e.actor === rootId ? "" : ` › ${e.actor}`;
    const move = e.kind === "transition" || e.kind === "restored" ? `${formatValue(e.from) || "∅"} → ${formatValue(e.to)}` : e.target ? `→ ${e.target}` : "";
    const from = e.source !== "external" && e.kind === "transition" ? ` (from ${e.source})` : "";
    method(
      `%c${key}${actor}%c ${e.kind} %c${e.event.type}%c ${move}${from}${e.detail ? ` · ${e.detail}` : ""}`,
      "color:#a1a1aa",
      KIND_STYLE[e.kind] ?? "",
      "font-weight:bold",
      "color:inherit",
      e.event,
    );
  }
}

export const viewStore = {
  set(key: string, raw: MachineView) {
    const view = normalizeView(raw);
    views.set(key, view);
    forgetArrivals(key);
    forgetStates(key);
    older.delete(key);
    emit();
  },
  commit(key: string, frame: MachineCommit) {
    const view = views.get(key);
    if (!view) return;
    const entries = fresh(view, frame);
    logEntries(key, view.machineId, entries);
    const next = apply(key, view, frame, entries);
    views.set(key, next);
    for (const entry of entries) arrival.set(`${key}#${entry.seq}`, ++arrivals);
    emit();
  },
  delete(key: string) {
    views.delete(key);
    emit();
  },
  get: (key: string) => views.get(key),
  all: () => [...views.entries()],
  frames: () => ({ ...frames }),
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};

/** Does any object have entries older than the ones the page has? A journal that starts at seq 1 is whole. */
export const hasOlder = () => [...views.values()].some((v) => (v.journal[0]?.seq ?? 1) > 1);

/** How many entries `loadOlder` added, over every object. */
export const olderCount = () => [...older.values()].reduce((a, b) => a + b, 0);

/**
 * Load each object's entries before the oldest the page has, with its `history()` callable.
 * Resolves to how many arrived. An object without `history()` just adds none.
 */
export async function loadOlder(limit = 100): Promise<number> {
  const counts = await Promise.all(
    [...views].map(async ([key, view]) => {
      const [first] = view.journal;
      if (!first || first.seq <= 1 || !callers.has(key)) return 0;
      const page = normalize(
        await callOn(key, "history", [{ before: first.seq, limit }])
          .then(decodeEntries)
          .catch((error: unknown) => {
            if (!isMissingMethod(error, "history")) console.warn(`${key}: couldn't load older entries`, error);
            return [];
          }),
      );
      const current = views.get(key);
      if (!current) return 0;
      const seen = new Set(current.journal.map((e) => e.seq));
      const added = page.filter((e) => !seen.has(e.seq));
      if (!added.length) return 0;
      older.set(key, (older.get(key) ?? 0) + added.length);
      views.set(key, { ...current, journal: [...added, ...current.journal] });
      return added.length;
    }),
  );
  const total = counts.reduce((a, b) => a + b, 0);
  if (total) emit();
  return total;
}

/** A JSON frame with a string `type`. The objects send only frame types the app knows. */
export function parseFrame<T extends { type: string }>(data: string): T | undefined {
  const frame: unknown = JSON.parse(data);
  return typeof frame === "object" && frame !== null && "type" in frame && typeof frame.type === "string" ? (frame as T) : undefined;
}

export function useAllViews() {
  useSyncExternalStore(viewStore.subscribe, () => version);
  return viewStore.all();
}

/** Changes whenever any view does: a cheap dependency for derived state. */
export const useViewsVersion = () => useSyncExternalStore(viewStore.subscribe, () => version);

/**
 * Connect to one Durable Object over its WebSocket. Nothing polls.
 * Mount once per object; read it anywhere with `useView`. `onFrame` gets the frames
 * that aren't the machine's own (`xstate.commit`, `xstate.reset`).
 */
export function useMachine(agent: string, name: string, onFrame?: (frame: { type: string }) => void) {
  const key = `${agent}/${name}`;
  const connection = useAgent<MachineView>({
    agent,
    name,
    onStateUpdate: (view) => {
      // An object nothing has created yet has no state; its first view arrives as a reset frame.
      if (!view) return;
      let decoded: MachineView;
      try {
        decoded = decodeView(view);
      } catch (error) {
        console.warn(`${key}: ignored a view that doesn't match MachineView`, error);
        return;
      }
      console.info(`%c${key}%c connected · ${formatValue(view.root.value)}`, "color:#a1a1aa", "color:#34d399", view);
      viewStore.set(key, decoded);
    },
    onMessage: (message: MessageEvent) => {
      if (typeof message.data !== "string") return;
      const frame = parseFrame(message.data);
      if (!frame) return;
      frames.count++;
      frames.bytes += message.data.length;
      if (frame.type !== "xstate.commit" && frame.type !== "xstate.reset") return onFrame?.(frame);
      let decoded: MachineCommit | MachineReset;
      try {
        decoded = decodeFrame(frame);
      } catch (error) {
        console.warn(`${key}: ignored a ${frame.type} frame that doesn't match its schema`, error);
        return;
      }
      if (decoded.type === "xstate.commit") viewStore.commit(key, decoded);
      else viewStore.set(key, decoded.view);
    },
  });
  const send = useCallback(
    async (event: AnyEvent): Promise<SendResult> => decodeSendResult(await connection.call("send", [event])),
    [connection],
  );
  useEffect(() => {
    senders.set(key, send);
    callers.set(key, (method, args) => connection.call(method, args));
    if (connection.identified) connected.add(key);
    else connected.delete(key);
    emit();
  }, [key, send, connection, connection.identified]);
  useEffect(
    () => () => {
      senders.delete(key);
      callers.delete(key);
      connected.delete(key);
      viewStore.delete(key);
    },
    [key],
  );
  return connection;
}

/** Read a connected object's live view, and send it client-allowed events. */
export function useView(agent: string, name: string) {
  const key = `${agent}/${name}`;
  useSyncExternalStore(viewStore.subscribe, () => version);
  const send = useCallback((event: AnyEvent): Promise<SendResult> => sendTo(key, event), [key]);
  return { key, view: views.get(key), send, connected: connected.has(key) };
}

/** Send a client-allowed event to a connected object by key ("Order/a1b2c3"). */
export const sendTo = (key: string, event: AnyEvent): Promise<SendResult> =>
  senders.get(key)?.(event) ?? Promise.resolve({ ok: false, error: "Not connected" });

/** Call one of a connected object's client callables by key ("Order/a1b2c3"). */
export const callOn = (key: string, method: string, args: unknown[]): Promise<unknown> =>
  callers.get(key)?.(method, args) ?? Promise.reject(new Error(`${key} is not connected`));

type ClockMethod = "next" | "nextMachine" | "play" | "pause" | "setPace";

// The debugger clock: one connection, shared by the controls and the System map. Without a
// Clock connection (see `useClockConnection`), the clock always plays and nothing parks.
let clockState: ClockState = { playing: true, pace: 0, parked: [] };
let clockCall: ((method: ClockMethod, args?: unknown[]) => Promise<unknown>) | undefined;
const clockListeners = new Set<() => void>();
const setClock = (state: ClockState) => {
  clockState = state;
  for (const l of clockListeners) l();
};

/** Mount once, if the app has a debugger clock. */
export function useClockConnection(agent = "Clock", name = "global") {
  const connection = useAgent<ClockState>({
    agent,
    name,
    onStateUpdate: setClock,
    onMessage: (message: MessageEvent) => {
      if (typeof message.data !== "string") return;
      const frame = parseFrame<ClockFrame>(message.data);
      if (frame?.type === "clock") setClock(frame.state);
    },
  });
  useEffect(() => {
    clockCall = (method, args = []) => connection.call(method, args);
    return () => {
      clockCall = undefined;
    };
  }, [connection]);
}

export function useClock() {
  const state = useSyncExternalStore(
    (l) => {
      clockListeners.add(l);
      return () => clockListeners.delete(l);
    },
    () => clockState,
  );
  const call = useCallback((method: ClockMethod, args?: unknown[]) => clockCall?.(method, args), []);
  return { ...state, call };
}

/**
 * Resolve once `done` holds for the live views and clock. It's checked on every
 * commit and clock frame the page already receives; nothing polls.
 */
export function waitUntil(done: (views: ReadonlyMap<string, MachineView>, clock: ClockState) => boolean): Promise<void> {
  return new Promise((resolve) => {
    const check = () => {
      if (!done(views, clockState)) return;
      listeners.delete(check);
      clockListeners.delete(check);
      resolve();
    };
    listeners.add(check);
    clockListeners.add(check);
    check();
  });
}

/** A small external store: one value, many readers. */
export function cell<T>(initial: T) {
  let value = initial;
  const ls = new Set<() => void>();
  const set = (next: T) => {
    if (Object.is(next, value)) return;
    value = next;
    for (const l of ls) l();
  };
  const use = () =>
    useSyncExternalStore(
      (l) => {
        ls.add(l);
        return () => ls.delete(l);
      },
      () => value,
    );
  return { set, use, get: () => value };
}

/** A point in an object's history: one journal entry. */
export type Point = { owner: string; seq: number; at: number };

// The event under the pointer in the events panel, and the one clicked to pin it.
const hovered = cell<Point | undefined>(undefined);
const pinned = cell<Point | undefined>(undefined);
export const setHovered = hovered.set;
export const setPinned = pinned.set;
export const usePinned = pinned.use;
/** The point the diagrams show: hovered, else pinned, else live (undefined). */
export function useInspected(): Point | undefined {
  const h = hovered.use();
  const p = pinned.use();
  return h ?? p;
}

/** The diagram node you clicked ("part:Order~a1b2c3", "Order~a1b2c3/cart"): zoomed to, and its object's state shown. */
const selectedNode = cell<string | undefined>(undefined);
export const setSelectedNode = selectedNode.set;
export const useSelectedNode = selectedNode.use;

// The app is sending something the system will react to (a command, a scripted scenario).
const sending = cell(false);
export const setSending = sending.set;
export const useSending = sending.use;

/** Is a view still working, beyond its outbox? The app knows: a call to a payment provider, say. */
export type Busy = (key: string, view: MachineView) => boolean;

/** Something is still moving: something being sent, a parked or queued message, or a view `busy` says is working. */
export function useInFlight(busy?: Busy) {
  const all = useAllViews();
  const clock = useClock();
  const isSending = sending.use();
  if (isSending || clock.parked.length) return true;
  return all.some(([key, v]) => v.outbox.length > 0 || Boolean(busy?.(key, v)));
}

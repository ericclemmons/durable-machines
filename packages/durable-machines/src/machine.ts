import { RpcTarget, type DurableObject } from "cloudflare:workers";
import { Lifecycle, LifecycleCapability, type DurableObjectCapability } from "agents/lifecycle";
import { WebSockets } from "agents/websockets";
import { DurabilityAlarms, every } from "durability";
import { Effect, Exit, Predicate } from "effect";
import {
  deliverEvent,
  machineToJSON,
  stopActor,
  type Actor,
  type AnyActor,
  type AnyStateMachine,
  type DeadLetterDetail,
  type EventFromLogic,
  type InputFrom,
  type OutputFrom,
  type SnapshotFrom,
  type StateMachine,
  type TimerKey,
} from "xstate";
import { createDurable, type DurableCheckpoint, type DurableExecution, type DurableExecutionAdapter, type DurableSnapshot } from "xstate/durable";
import { callDurableObject, restartIfNameless } from "./do-call.ts";
import { formatCoverage, graphCoverage } from "./graph-coverage.ts";
import { diff } from "./json-patch.ts";
import { MachineOperations, type AnyOperation, type Operation } from "./operations.ts";
import { DAY_MS, EMPTY_DOC, forClients, Journal, wideEvent, type JournalDoc, type JournalHead, type JournalOptions } from "./journal.ts";
import type {
  ActorView,
  AnyEvent,
  Envelope,
  HistoryRequest,
  JournalEntry,
  MachineCommit,
  MachineReset,
  ClockSettings,
  MachineView,
  ObjectState,
  OutboxItem,
  ParkRequest,
  ParkResult,
  SendResult,
} from "./protocol.ts";

const STORAGE_KEY = "xstate:actor";
const INPUT_KEY = "xstate:input";
const CLOCK_KEY = "xstate:clock";
/** When the root machine reached a final state, for `deleteWhenDone`. */
const DONE_KEY = "xstate:done-at";
/** The tombstone `deleteWhenDone` leaves: when the object was deleted. */
const DELETED_KEY = "xstate:deleted";
/** How soon `expire` looks again when outbox messages still wait to go out. */
const EXPIRE_RETRY_MS = 10 * 60_000;
const OUTBOX_TABLE = "xstate_outbox";
// A parked outbox message waits this far out until the clock releases it.
const PARKED_FOR = 365 * DAY_MS;
// Attempts before an outbox message is given up, and the backoff between them.
const DELIVERY_ATTEMPTS = 5;
const RETRY_BASE_MS = 250;
/** Outbox rows one `deliver` run takes; the alarm comes back for the rest. */
const DELIVERY_BATCH = 50;
const RETRY_MAX_MS = 10_000;
const INBOX_SIZE = 500;
// While an invoked promise or callback runs, the wake job comes back this often. After an
// eviction it starts the object again, and restoring restarts the child.
const RESUME_MS = 10_000;
const OVERLOAD_LIMIT = 8;

/** A logical timer the adapter accepted, with the absolute deadline it accepted, and the trace that set it. */
type Timer = { address: string; timer: TimerKey; at: number; traceId?: string };
type Saved = {
  checkpoint: DurableCheckpoint;
  timers: Record<string, Timer>;
  /** The trace each live child was started in, by address: what it reports up in. */
  traces?: Record<string, string>;
  /** Only in objects saved before the journal had its own table. */
  journal?: JournalEntry[];
  seq: number;
  inbox: string[];
  deadLetters: number;
};
// Written by the createActor core: a bare persisted snapshot, timers inside it.
type Legacy = Omit<Saved, "checkpoint" | "timers" | "traces"> & { snapshot: unknown };
type Delivery = { binding: string; name: string; event: AnyEvent; envelope: Envelope };
type Outgoing = { id: string; delivery: Delivery; time: number; parked: boolean };
/** One `xstate_outbox` row: a message waiting to be delivered. `due` is when the next attempt runs. */
type OutboxRow = { id: string; delivery: Delivery; due: number; attempts: number; overloads: number };
type Receiver = { send(event: AnyEvent, envelope?: Envelope): Promise<SendResult> };

const isReceivers = (value: unknown): value is { getByName(name: string): Receiver } =>
  Predicate.hasProperty(value, "getByName") && typeof value.getByName === "function";

/** The actors a machine declares in `setup({ actors })`, by key. */
type ActorsOf<TLogic> =
  TLogic extends StateMachine<any, any, any, any, any, any, any, any, any, any, any, infer TActors, any, any, any, any> ? TActors : never;

/** What `machine.provide()` takes: `actions`, `actors`, `guards` and `delays`. */
// `Parameters<>` collapses provide()'s generic actor map to `{}`, so actors are mapped from the machine instead.
type Implementations<TLogic extends AnyStateMachine> = Omit<NonNullable<Parameters<TLogic["provide"]>[0]>, "actors"> & {
  /** Implementations of the actors declared in `setup({ actors })`, with the same input and output types. */
  actors?: { [K in keyof ActorsOf<TLogic>]?: ActorsOf<TLogic>[K] };
};

type CreatedBy<TLogic extends AnyStateMachine> = { event: string; input: (event: AnyEvent, name: string) => InputFrom<TLogic> };

type Creation<TLogic extends AnyStateMachine> =
  | {
      /**
       * Input for a fresh actor. It gets the object's name, so `getByName("order-42")`
       * starts an order machine for order 42. Called once, the first time the object
       * starts; after that the actor is restored from storage.
       */
      input?: (name: string) => InputFrom<TLogic>;
      createdBy?: never;
    }
  | {
      input?: never;
      /**
       * For objects another object creates, such as one per order: there is no actor
       * until `event` arrives. Its input comes from that event and is saved. Other
       * events are rejected until then, and `reset()` makes the object wait again.
       * The event itself isn't sent to the machine: it starts it.
       */
      createdBy: CreatedBy<TLogic>;
    };

export type DurableMachineOptions<TLogic extends AnyStateMachine> = Implementations<TLogic> &
  Creation<TLogic> & {
    /** Machines of spawned children, so clients can draw them. */
    children?: Record<string, AnyStateMachine>;
    /** Event types WebSocket clients may send. Defaults to none: clients only watch. */
    clientEvents?: ReadonlyArray<EventFromLogic<TLogic>["type"]>;
    /** How many recent journal entries clients get. Defaults to 120. Older ones stay in the journal; read them with `history()`. */
    journalSize?: number;
    /** Retention and cold storage for the journal. Entries are kept 30 days by default. */
    journal?: JournalOptions;
    /** @deprecated Use `journal: { maxAgeMs }`. Delete journal entries older than this many days, once a day. */
    journalRetentionDays?: number;
    /**
     * The trace an event from outside starts (a Worker route, a client), when it has no envelope.
     * Every row it journals and every message it causes carries this id. Defaults to a new UUID.
     * Checkout uses the order id, so one order is one trace.
     */
    traceId?: (event: EventFromLogic<TLogic>, name: string) => string | undefined;
    /** Log one structured line per journal entry for Workers Logs. Defaults to true; `false` turns them off. */
    wideEvents?: boolean;
    /** Delay, in ms, before each outbox message is sent, so people can watch it travel. Defaults to 0. */
    pace?: number;
    /** The debugger clock. While it is paused, hops park there until released. */
    park?: (request: ParkRequest) => Promise<ParkResult>;
    /**
     * Delete the object's storage (`storage.deleteAll()`) once the machine has been in a final
     * state this long, so finished objects stop costing storage. `true` means 30 days. Off by default.
     */
    deleteWhenDone?: boolean | { afterMs: number };
    /**
     * Invoked actors that run as `durability` operations: timeouts, retries, a result that is
     * read back after eviction, and an optional fallback. Keyed like `actors`. See `Operation`.
     */
    operations?: { [K in keyof ActorsOf<TLogic>]?: Operation<InputFrom<ActorsOf<TLogic>[K]>, OutputFrom<ActorsOf<TLogic>[K]>, any> };
  };

/**
 * A Lifecycle capability that turns a Durable Object into one durable XState actor.
 * Lifecycle serves its WebSockets and starts it; `durability` owns its alarm.
 * It is the Durable Object host adapter for XState's `createDurable`.
 *
 * - Drives the pure loop: `restore()` on wake, then `transition()` + `executeEffects()`
 *   per event. Adapter operations only record intents; one SQLite transaction then
 *   writes the checkpoint, journal entries, inbox ids, outbox rows and the alarms that wake them.
 * - Appends every journal entry to a `durability` DurabilityLog with the JSON Patch that undoes
 *   it; `history()` pages through it and `history.at(seq)` rebuilds the object as of an entry.
 * - `durability` owns the object's alarm. Three named alarms on the `durable-machines` channel
 *   do the scheduled work: `wake` fires timers, `deliver` runs the outbox, `prune` trims the journal daily.
 * - `after` and `timeout` timers are `scheduleTimer` calls, kept as absolute
 *   deadlines and woken by the `wake` alarm at the earliest.
 * - `deliver()` is a transactional outbox: the message is written to `xstate_outbox`
 *   in the same SQLite transaction as the snapshot that produced it, and journaled as
 *   `sent` right after the transition that queued it. Receivers deduplicate by
 *   message id, so retries are effectively once.
 * - Delivery follows the Durable Object error guidance: fresh stub per attempt,
 *   backoff on `.retryable`, no hammering on `.overloaded`. A message that cannot
 *   be delivered goes back into the machine as `outbox.failed`.
 * - Implements `SyncedState`: a client gets the full view once on connect, then
 *   only `xstate.commit` frames with the processed events and changed snapshots.
 */
export class DurableMachine<TLogic extends AnyStateMachine> extends LifecycleCapability {
  readonly #options: DurableMachineOptions<TLogic>;
  readonly #logic: TLogic;
  readonly #env: Record<string, unknown>;
  readonly #host: Lifecycle;
  /** Serves `/agents/*` WebSocket connections: clients get the view on connect, then commits. */
  readonly webSockets: WebSockets;
  readonly #definitions: Record<string, unknown>;
  #durable: DurableExecution<TLogic> | undefined;
  #state: DurableSnapshot<TLogic> | undefined;
  #generation = 0;
  #timers = new Map<string, Timer>();
  #mailbox: Array<{ event: AnyEvent; source: string | undefined; traceId: string | undefined }> = [];
  #outgoing: Outgoing[] = [];
  #turn: Promise<unknown> = Promise.resolve();
  #inTurn = false;
  #kicked = false;
  /** Saved entries, the most recent `journalSize`. */
  #journal: JournalEntry[] = [];
  /** Entries since the last save. */
  #fresh: JournalEntry[] = [];
  /** The last entry of the root transition whose actions are running: `sent` entries go after it. */
  #anchor: JournalEntry | undefined;
  #acting = false;
  /** The input from `createdBy`'s event, saved with the first checkpoint. */
  #creating: { input: unknown } | undefined;
  #seq = 0;
  #inbox: string[] = [];
  #deadLetters = 0;
  #names = new Map<string, string>();
  #lastSnapshot = new Map<string, unknown>();
  #unhandled = new WeakMap<object, JournalEntry>();
  #pending: Promise<unknown>[] = [];
  #rejection: string | undefined;
  #source: string | undefined;
  /** When the `wake` and `deliver` alarms are set for. In memory only: every start arms both again. */
  #wakeAt: number | undefined;
  #deliverAt: number | undefined;
  #expireAt: number | undefined;
  readonly #operations: MachineOperations | undefined;
  /** Set when `deleteWhenDone` deleted this object; it rejects everything until `reset()`. */
  #deletedAt: number | undefined;
  /** Outbox rows a `deliver` run is working on now. */
  readonly #inFlight = new Set<string>();
  /** Outbox rows the next save deletes, with the turn that gave them up. */
  #dropped = new Set<string>();
  readonly #ctx: DurableObjectState;
  readonly #alarms: DurabilityAlarms<"wake" | "deliver" | "prune" | "expire", "on">;
  #restoring = false;
  #sentSeq = 0;
  #prints = new Map<string, string>();
  #clock: ClockSettings = { playing: true, pace: 0 };
  #holds = new Map<string, () => void>();
  readonly #log: Journal;
  /** The object as of the newest recorded entry; entries take a copy, for their undo patches. */
  #doc: JournalDoc = EMPTY_DOC;
  #docAfter = new WeakMap<JournalEntry, JournalDoc>();
  /** `sent` entries and the transition that queued them. Its seq is final only on save. */
  #causes = new WeakMap<JournalEntry, JournalEntry>();
  /** The trace of the turn running now. */
  #trace: string | undefined;
  /** The message the turn running now handles: its id goes on the rows from its sender. */
  #incoming: { messageId: string; from: string } | undefined;
  /** The trace each child was started in, by address. A child reporting up outside a turn continues it. */
  #childTraces = new Map<string, string>();

  /**
   * Journal entries before `before` (a `seq`), oldest first, up to `limit` (default 200, at most 1000).
   * `history.at(seq)` is the object as it was right after entry `seq`, rebuilt on the server from
   * the newest state and the entries' undo patches. Undefined once an entry it needs was trimmed.
   */
  readonly history: ((request?: HistoryRequest) => Promise<JournalEntry[]>) & { at(seq: number): Promise<ObjectState | undefined> } = Object.assign(
    async ({ before, limit = 200 }: HistoryRequest = {}) => {
      await this.start();
      await this.lifecycle.ready();
      return forClients(await this.#log.page(before ?? Number.MAX_SAFE_INTEGER, Math.min(Math.max(1, limit), 1000)));
    },
    {
      at: async (seq: number) => {
        await this.start();
        await this.lifecycle.ready();
        return this.#log.at(seq, this.#journal);
      },
    },
  );

  /**
   * Run `logic` in the Durable Object `host`. Call it from a field initializer:
   *
   * ```ts
   * readonly machine = new DurableMachine(this, orderMachine, { input: (id) => ({ orderId: id }) });
   * ```
   *
   * `actions`, `actors`, `guards` and `delays` are passed to `logic.provide()`.
   * The machine installs the object's Lifecycle and WebSocket handling itself.
   */
  constructor(host: DurableObject<object>, logic: TLogic, options: DurableMachineOptions<TLogic> = {} as DurableMachineOptions<TLogic>) {
    super("xstate");
    if (options.input && options.createdBy) throw new Error("Pass either input or createdBy, not both");
    const { env, ctx } = host as unknown as { env: Record<string, unknown>; ctx: DurableObjectState };
    const specs = options.operations as Record<string, AnyOperation> | undefined;
    const operations = specs && Object.keys(specs).length ? new MachineOperations(ctx, specs, () => this.lifecycle.name, (to, eventType) => this.hold(to, eventType)) : undefined;
    this.#operations = operations;
    const { actions, guards, delays } = options as { actions?: unknown; guards?: unknown; delays?: unknown };
    const actors = operations || options.actors ? { ...options.actors, ...operations?.actors() } : undefined;
    this.#options = options;
    this.#logic = (actions || actors || guards || delays ? logic.provide({ actions, actors, guards, delays } as never) : logic) as TLogic;
    this.#env = env;
    this.#ctx = ctx;
    const days = options.journalRetentionDays;
    this.#log = new Journal(ctx, { ...(days === undefined ? {} : { maxAgeMs: days * DAY_MS }), ...options.journal });
    this.#clock = { playing: true, pace: options.pace ?? 0 };
    this.#alarms = new DurabilityAlarms({
      context: ctx,
      channel: "durable-machines",
      // Timers after an eviction fire within a second of their deadline, not 15.
      alarmMinDelayMs: 1_000,
      activity: () => "on" as const,
      handlers: {
        wake: () => this.#wake(),
        deliver: () => this.#deliverDue(),
        prune: every(DAY_MS, async () => {
          await this.#log.trim();
        }),
        expire: () => this.#expire(),
      },
      // The handlers keep going until their work is done; a timeout only means a slow receiver.
      retries: { maxAttempts: 10 },
      attemptTimeoutMs: 60_000,
      methods: { wake: { retryTimeouts: true }, deliver: { retryTimeouts: true }, prune: { retryTimeouts: true }, expire: { retryTimeouts: true } },
    });
    // One library owns the alarm. Lifecycle installs only the handlers the object doesn't have,
    // so it never sees an alarm and never sets one: this machine pushes no Lifecycle jobs.
    if ("alarm" in host) {
      throw new Error("DurableMachine runs the object's alarm() through durability. Remove alarm() and attach durability helpers with { context: ctx }: they share it.");
    }
    Object.defineProperty(host, "alarm", {
      value: async (info?: AlarmInvocationInfo) => {
        await this.start();
        // A deleted object has nothing scheduled; running the scheduler would write its tables back.
        if (this.#deletedAt !== undefined) return;
        await this.#alarms.alarm(info);
      },
      configurable: true,
    });
    this.webSockets = new WebSockets({ state: this, callables: new MachineCallables(this) });
    this.#host = Lifecycle.install(restartIfNameless(host, ctx)).use(this).use(this.webSockets);
    this.#definitions = Object.fromEntries(
      [[logic.id, logic] as const, ...Object.entries(options.children ?? {})].map(([key, machine]) => [key, machineToJSON(machine)]),
    );
    // A machine with a hidden edge would draw a diagram that lies. Refuse to run it.
    const problems = Object.entries(this.#definitions).map(([id, json]) => formatCoverage(id, graphCoverage(json))).filter(Boolean);
    if (problems.length) throw new Error(`Machine graph is incomplete:\n${problems.join("\n")}`);
  }

  override async onStart(): Promise<void> {
    this.#deletedAt = this.lifecycle.storage.kv.get<number>(DELETED_KEY);
    // Deleted by `deleteWhenDone`: no machine, no tables, no alarms. Only `reset()` revives it.
    if (this.#deletedAt !== undefined) return;
    await this.#exclusive(async () => {
      this.#createTables();
      this.#moveLifecycleJobs();
      await this.#boot();
      await this.#save();
      // A start after an eviction: nothing in memory says what the alarms are set for.
      await this.#tx(() => this.#armDeliver());
      this.#markSent();
    });
    this.#pending.push(this.#alarms.raiseActivity("on"));
    await this.#drain();
  }

  #createTables() {
    this.#ctx.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS ${OUTBOX_TABLE} (id TEXT PRIMARY KEY, delivery TEXT NOT NULL, due INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, overloads INTEGER NOT NULL DEFAULT 0)`,
    );
  }

  /** What a deleted object answers. */
  #gone() {
    return `${this.#self} was deleted on ${new Date(this.#deletedAt ?? 0).toISOString()}, after it finished (deleteWhenDone)`;
  }

  /**
   * Objects from before durability owned the alarm keep their work in Lifecycle's job table.
   * Outbox messages move into `xstate_outbox` with their due time; they keep their ids, so
   * receivers still deduplicate them. Wake and prune jobs are dropped: the timers in the
   * checkpoint and `raiseActivity` arm their alarms again. Read and deleted with SQL, because
   * Lifecycle's own `cancel` would re-arm, and so delete, the alarm durability now owns.
   */
  #moveLifecycleJobs() {
    const { sql } = this.#ctx.storage;
    if (!sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'cf_agents_jobs'").toArray().length) return;
    const [others] = sql.exec<{ n: number }>("SELECT count(*) AS n FROM cf_agents_jobs WHERE capability != 'xstate'").toArray();
    if (others?.n) {
      console.warn(`DurableMachine: ${others.n} Lifecycle jobs of other capabilities are waiting in cf_agents_jobs. They won't run: durability owns this object's alarm.`);
    }
    const jobs = sql.exec<{ id: string; fn: string; time: number; payload: string | null }>("SELECT id, fn, time, payload FROM cf_agents_jobs WHERE capability = 'xstate'").toArray();
    if (!jobs.length) return;
    this.#ctx.storage.transactionSync(() => {
      for (const { id, fn, time, payload } of jobs) {
        if (fn === "deliver" && payload) sql.exec(`INSERT OR IGNORE INTO ${OUTBOX_TABLE} (id, delivery, due) VALUES (?, ?, ?)`, id, payload, time);
      }
      sql.exec("DELETE FROM cf_agents_jobs WHERE capability = 'xstate'");
    });
    const moved = jobs.filter((job) => job.fn === "deliver").length;
    if (moved) console.log(`DurableMachine: moved ${moved} outbox messages from Lifecycle jobs`);
  }

  /** Add another Lifecycle capability to the object. Call it before the object starts. */
  use(capability: DurableObjectCapability): this {
    // Lifecycle jobs need Lifecycle's alarm, which this machine doesn't let it install.
    if ("onJob" in capability && typeof capability.onJob === "function") {
      throw new Error("DurableMachine owns the object's alarm through durability, so Lifecycle jobs never run. Schedule with a durability helper ({ context: ctx }) instead of onJob.");
    }
    this.#host.use(capability);
    return this;
  }

  /**
   * Tests run a `deliver` pass directly with this, to make two of them overlap.
   * @internal Not part of the API: left out of the published types.
   */
  [Symbol.for("durable-machines.deliverDue")](): Promise<void> {
    return this.#deliverDue();
  }

  /** Start the object. Every method here calls it; RPC calls bypass `fetch`, so this is how the object wakes. */
  start(): Promise<void> {
    return this.#host.start();
  }

  /** The current snapshot. Read-only: change it with `send()`. */
  get snapshot(): SnapshotFrom<TLogic> {
    if (this.#deletedAt !== undefined) throw new Error(this.#gone());
    if (!this.#state) throw new Error(this.#durable ? `${this.#self} hasn't been created yet` : "DurableMachine has not started");
    return this.#state as SnapshotFrom<TLogic>;
  }

  /** @deprecated Read `snapshot`. There is no live root actor; the host drives pure transitions. */
  get actor(): Pick<Actor<TLogic>, "id" | "getSnapshot"> {
    return { id: this.#logic.id, getSnapshot: () => this.snapshot };
  }

  #broadcast(frame: string) {
    for (const connection of this.webSockets.getConnections()) connection.send(frame);
  }

  get #self() {
    return `${this.lifecycle.className}/${this.lifecycle.name}`;
  }

  /**
   * Send an event, wait for it to commit, and report whether the machine accepted it.
   * Messages from other objects carry an envelope; a repeated message id is acknowledged
   * without being processed again. With `createdBy`, its event creates the actor instead.
   */
  send(event: EventFromLogic<TLogic>, envelope?: Envelope): Promise<SendResult> {
    return this.#send(event, envelope);
  }

  /** Create the actor from its `createdBy` event. Repeats are acknowledged without effect. */
  async create(event: AnyEvent, envelope?: Envelope): Promise<SendResult> {
    const createdBy = this.#options.createdBy;
    if (createdBy?.event !== event.type) return { ok: false, error: `${this.lifecycle.className} isn't created by "${event.type}"` };
    return this.#send(event, envelope);
  }

  async #send(event: AnyEvent, envelope?: Envelope): Promise<SendResult> {
    await this.start();
    await this.lifecycle.ready();
    if (this.#deletedAt !== undefined) return { ok: false, error: this.#gone() };
    const createdBy = this.#options.createdBy;
    if (createdBy && event.type === createdBy.event) return this.#create(createdBy, event, envelope);
    const result = await this.#exclusive(() =>
      this.#traced(event, envelope, async (): Promise<SendResult> => {
        if (!this.#state) return { ok: false, error: `${this.#self} hasn't been created yet` };
        if (envelope && this.#inbox.includes(envelope.messageId)) {
          this.#record({ kind: "duplicate", actor: this.#logic.id, event, from: null, to: null, source: envelope.from });
          await this.#save();
          this.#commit();
          return { ok: true, value: this.#value(), duplicate: true };
        }
        this.#rejection = undefined;
        await this.#transact(async () => {
          await this.#step(event, envelope?.from);
          if (envelope) this.#inbox = [...this.#inbox, envelope.messageId].slice(-INBOX_SIZE);
        });
        if (this.#rejection) return { ok: false, error: this.#rejection };
        return { ok: true, value: this.#value() };
      }),
    );
    await this.#drain();
    return result;
  }

  async #create(createdBy: CreatedBy<TLogic>, event: AnyEvent, envelope?: Envelope): Promise<SendResult> {
    const result = await this.#exclusive(() => this.#traced(event, envelope, async (): Promise<SendResult> => {
      if (this.#state) return { ok: true, value: this.#value(), duplicate: true };
      this.#creating = { input: toJSON(createdBy.input(event, this.lifecycle.name)) };
      this.#source = envelope?.from;
      try {
        await this.#boot();
        if (envelope) this.#inbox = [envelope.messageId];
        await this.#save();
      } catch (error) {
        this.#creating = undefined;
        await this.#boot();
        throw error;
      } finally {
        this.#creating = undefined;
        this.#source = undefined;
      }
      // Clients that connected before the object existed get their first view now.
      this.#broadcast(JSON.stringify({ type: "xstate.reset", view: this.#view() } satisfies MachineReset));
      this.#markSent();
      return { ok: true, value: this.#value() };
    }));
    await this.#drain();
    return result;
  }

  /**
   * Run a turn inside a trace: the incoming envelope's, else the `traceId` option's, else a new one.
   * Rows from the envelope's sender get its message id.
   */
  #traced<T>(event: AnyEvent, envelope: Envelope | undefined, fn: () => Promise<T>): Promise<T> {
    const traceId =
      validTrace(envelope?.traceId) ??
      validTrace(envelope?.messageId) ??
      validTrace(this.#options.traceId?.(event as EventFromLogic<TLogic>, this.lifecycle.name)) ??
      crypto.randomUUID();
    return this.#inTrace(traceId, envelope && { messageId: envelope.messageId, from: envelope.from }, fn);
  }

  /** Run a turn in `traceId`; undefined for turns no single trace caused (timers and children set their own). */
  async #inTrace<T>(traceId: string | undefined, incoming: { messageId: string; from: string } | undefined, fn: () => Promise<T>): Promise<T> {
    this.#trace = traceId;
    this.#incoming = incoming;
    try {
      return await fn();
    } finally {
      this.#trace = undefined;
      this.#incoming = undefined;
    }
  }

  /** Send from a WebSocket client. Only `clientEvents` are allowed. */
  async sendFromClient(event: AnyEvent): Promise<SendResult> {
    if (!this.#options.clientEvents?.includes(event.type)) {
      return { ok: false, error: `Clients may not send "${event.type}"` };
    }
    return this.#send(event);
  }

  /**
   * Queue an event for the actor in another Durable Object (`env[binding]`,
   * addressed by name). Call it from action implementations: it only records the
   * message, which is written in the same transaction as the transition.
   */
  deliver(binding: string, name: string, event: AnyEvent): void {
    const messageId = crypto.randomUUID();
    const { playing, pace } = this.#clock;
    // A message sent outside any trace starts its own.
    const traceId = this.#trace ?? messageId;
    const delivery = { binding, name, event: toJSON(event), envelope: { messageId, from: this.#self, traceId } };
    this.#outgoing.push({ id: `msg:${messageId}`, delivery, time: Date.now() + (playing ? pace : PARKED_FOR), parked: !playing });
    this.#recordSent(delivery.event, `${binding}/${name}`, messageId, traceId);
    if (!this.#inTurn) this.#kick();
  }

  /**
   * Wait before a hop that isn't an outbox message (a Workflow dispatch, a
   * payment provider call): `pace` ms while the clock plays, or until released while it
   * is paused. Not durable: after eviction the invoked actor restarts and holds again.
   */
  async hold(to: string, eventType: string): Promise<void> {
    if (this.#clock.playing) return scheduler.wait(this.#clock.pace);
    const token = `hold:${crypto.randomUUID()}`;
    const released = new Promise<void>((resolve) => this.#holds.set(token, resolve));
    await this.#park({ token, to, eventType });
    return released;
  }

  /** Delay, in ms, the clock adds to every hop while playing. */
  get pace(): number {
    return this.#clock.pace;
  }

  /** Called by the clock. Resuming play releases everything this object parked. */
  async setClock(settings: ClockSettings): Promise<void> {
    await this.start();
    this.#clock = settings;
    this.lifecycle.storage.kv.put(CLOCK_KEY, settings);
    if (!settings.playing) return;
    for (const resume of this.#holds.values()) resume();
    this.#holds.clear();
    await this.#tx(() => {
      this.#ctx.storage.sql.exec(`UPDATE ${OUTBOX_TABLE} SET due = ? WHERE due > ?`, Date.now() + settings.pace, Date.now() + PARKED_FOR / 2);
      return this.#armDeliver();
    });
    this.#commit();
  }

  /** Let one parked hop run now. False when nothing here waits for it. */
  async release(token: string): Promise<boolean> {
    await this.start();
    const resume = this.#holds.get(token);
    if (resume) {
      this.#holds.delete(token);
      resume();
      return true;
    }
    const released = await this.#tx(async () => {
      const { rowsWritten } = this.#ctx.storage.sql.exec(`UPDATE ${OUTBOX_TABLE} SET due = ? WHERE id = ?`, Date.now(), token);
      if (rowsWritten) await this.#armDeliver();
      return rowsWritten > 0;
    });
    if (released) this.#commit();
    return released;
  }

  async #park(request: Omit<ParkRequest, "owner">) {
    const result = await this.#options.park?.({ ...request, owner: this.#self }).catch((error: unknown) => {
      // The clock is a debugging aid: without it, the hop runs now.
      console.warn("DurableMachine: park failed", request.token, error);
      return undefined;
    });
    // No clock, or it resumed play meanwhile: run now.
    if (!result?.parked) await this.release(request.token);
  }

  /** Run `fn` in one storage transaction: its outbox writes and the alarm it arms commit together. */
  #tx<T>(fn: () => T | Promise<T>): Promise<T> {
    return this.#ctx.storage.transaction(async () => fn());
  }

  /**
   * Make sure the `deliver` alarm fires by the earliest outbox row. Call it inside the transaction
   * that wrote the rows. An alarm already set sooner stays: the run then sets the next one.
   */
  async #armDeliver() {
    const [row] = this.#ctx.storage.sql.exec<{ due: number | null }>(`SELECT min(due) AS due FROM ${OUTBOX_TABLE}`).toArray();
    const due = row?.due ?? undefined;
    if (due === undefined || (this.#deliverAt !== undefined && this.#deliverAt <= due)) return;
    this.#deliverAt = due;
    await this.#alarms.deliver(due);
  }

  /** Outbox rows, earliest first. */
  #rows(where = "", limit = "", ...params: unknown[]): OutboxRow[] {
    return this.#ctx.storage.sql
      .exec<{ id: string; delivery: string; due: number; attempts: number; overloads: number }>(`SELECT * FROM ${OUTBOX_TABLE} ${where} ORDER BY due ${limit}`, ...params)
      .toArray()
      .map((row) => ({ ...row, delivery: JSON.parse(row.delivery) as Delivery }));
  }

  /** Discard the actor and its whole journal, then start a fresh one. With `createdBy`, wait to be created again. */
  async reset(): Promise<void> {
    await this.start();
    await this.lifecycle.ready();
    const revived = this.#deletedAt !== undefined;
    await this.#exclusive(async () => {
      const { kv } = this.lifecycle.storage;
      this.#createTables();
      // Alarms already set find nothing to do when they fire.
      this.#ctx.storage.sql.exec(`DELETE FROM ${OUTBOX_TABLE}`);
      kv.delete(STORAGE_KEY);
      kv.delete(INPUT_KEY);
      kv.delete(DONE_KEY);
      kv.delete(DELETED_KEY);
      this.#deletedAt = undefined;
      await this.#log.clear();
      await this.#operations?.reset();
      this.#wakeAt = undefined;
      // A finished machine set `expire`. A new run sets it again when it is done.
      await this.#alarms.expire.cancel();
      this.#expireAt = undefined;
      await this.#boot();
      await this.#save();
    });
    if (revived) this.#pending.push(this.#alarms.raiseActivity("on"));
    await this.#drain();
    if (!this.#state) return;
    this.#broadcast(JSON.stringify({ type: "xstate.reset", view: this.#view() } satisfies MachineReset));
    this.#markSent();
  }

  /** Everything a client draws: definitions, snapshots, journal and outbox. */
  async view(): Promise<MachineView> {
    await this.start();
    if (this.#deletedAt !== undefined) throw new Error(this.#gone());
    if (!this.#state) throw new Error(`${this.#self} hasn't been created yet`);
    return this.#view();
  }

  // SyncedState: the full view goes to each client once, on connect.
  get(): MachineView | undefined {
    if (!this.#state) return undefined;
    return this.#view();
  }

  set(): void {
    throw new Error("Machine state is read-only. Send an event instead.");
  }

  /** How long a finished machine is kept, from `deleteWhenDone`. */
  get #keepDone(): number | undefined {
    const option = this.#options.deleteWhenDone;
    return option === true ? 30 * DAY_MS : option ? option.afterMs : undefined;
  }

  /** Inside the save's transaction: once the root is done, set the `expire` alarm from when it got there. */
  async #armExpire(state: { status?: string }) {
    const keep = this.#keepDone;
    if (keep === undefined || state.status !== "done") return;
    const { kv } = this.lifecycle.storage;
    let doneAt = kv.get<number>(DONE_KEY);
    if (doneAt === undefined) {
      doneAt = Date.now();
      kv.put(DONE_KEY, doneAt);
    }
    if (this.#expireAt === doneAt + keep) return;
    this.#expireAt = doneAt + keep;
    await this.#alarms.expire(this.#expireAt);
  }

  /** The `expire` alarm. A machine still done when it fires has its storage deleted. */
  async #expire() {
    await this.start();
    await this.lifecycle.ready();
    const keep = this.#keepDone;
    const doneAt = this.lifecycle.storage.kv.get<number>(DONE_KEY);
    if (keep === undefined || doneAt === undefined || (this.#state as { status?: string } | undefined)?.status !== "done" || doneAt + keep > Date.now()) return;
    await this.#exclusive(async () => {
      // A message still waiting to go out (the last answer, say) would be lost: wait for it.
      if (this.#rows("", "LIMIT 1").length) {
        this.#expireAt = Date.now() + EXPIRE_RETRY_MS;
        await this.#tx(() => this.#alarms.expire(this.#expireAt!));
        return;
      }
      const { storage } = this.#ctx;
      // The alarm first: on compatibility dates before 2026-02-24, deleteAll() leaves it set.
      await storage.deleteAlarm();
      await storage.deleteAll();
      // A tombstone, so later messages are rejected instead of starting a new machine here.
      const deletedAt = Date.now();
      storage.kv.put(DELETED_KEY, deletedAt);
      // Written to disk before the abort, which drops writes not yet confirmed.
      await storage.sync();
      console.log(`DurableMachine: deleted ${this.#self}, done since ${new Date(doneAt).toISOString()}`);
      // Abort before the scheduler records this run, which would write its tables back. Memory
      // still holds the finished machine; the restart reads the tombstone.
      this.#ctx.abort("deleteWhenDone", { retryAlarm: false });
    });
  }

  /** The `wake` alarm: fire the timers that are due. Each fires in the trace that set it. */
  async #wake() {
    await this.start();
    await this.lifecycle.ready();
    this.#wakeAt = undefined;
    await this.#exclusive(() => this.#inTrace(undefined, undefined, () => this.#transact(() => this.#fireTimers())));
    await this.#drain();
  }

  /**
   * The `deliver` alarm: try the outbox rows that are due, then set the alarm for the next one.
   * Runs can overlap (the scheduler retries a run that timed out while it still goes on), so a
   * row already being delivered is skipped, and each outcome checks the row is still there.
   */
  async #deliverDue() {
    await this.start();
    await this.lifecycle.ready();
    const due = this.#rows("WHERE due <= ?", `LIMIT ${DELIVERY_BATCH}`, Date.now()).filter((row) => !this.#inFlight.has(row.id));
    await Promise.all(
      due.map(async (row) => {
        this.#inFlight.add(row.id);
        try {
          await this.#deliverOne(row);
        } catch (error) {
          await this.#poisoned(row, error);
        } finally {
          this.#inFlight.delete(row.id);
        }
      }),
    );
    // Rows past the batch are due now: the alarm comes straight back for them. Rows another run
    // is still sending don't count: they may be long overdue, which would loop this alarm. That
    // run sets the alarm when it finishes, and `onStart` does if an eviction cuts it off.
    const sending = [...this.#inFlight];
    const [row] = this.#ctx.storage.sql
      .exec<{ due: number }>(`SELECT due FROM ${OUTBOX_TABLE} WHERE id NOT IN (${sending.map(() => "?").join(", ")}) ORDER BY due LIMIT 1`, ...sending)
      .toArray();
    this.#deliverAt = row?.due;
    if (row) await this.#alarms.deliver(row.due);
  }

  /**
   * The machine threw handling a delivery's outcome. Try again later, not in a tight loop, and
   * drop the row once that happened `DELIVERY_ATTEMPTS` times, so one bad message can't loop forever.
   */
  async #poisoned({ id }: OutboxRow, error: unknown) {
    await this.#exclusive(async () => {
      const [row] = this.#rows("WHERE id = ?", "", id);
      if (!row) return;
      const { sql } = this.#ctx.storage;
      if (row.attempts + 1 >= DELIVERY_ATTEMPTS) {
        console.error(`DurableMachine: dropped outbox message ${id} after ${DELIVERY_ATTEMPTS} failed attempts to handle its outcome`, error);
        sql.exec(`DELETE FROM ${OUTBOX_TABLE} WHERE id = ?`, id);
        this.#commit(id);
        return;
      }
      console.error("DurableMachine: delivery failed", id, error);
      sql.exec(`UPDATE ${OUTBOX_TABLE} SET due = ?, attempts = ? WHERE id = ?`, Date.now() + RETRY_MAX_MS, row.attempts + 1, id);
    });
  }

  /** The row as it is now, or undefined if it left the outbox (delivered or given up by an overlapping run). */
  #row(id: string): OutboxRow | undefined {
    const [row] = this.#rows("WHERE id = ?", "", id);
    return row;
  }

  /**
   * One delivery attempt, following the Durable Object error guidance: a fresh stub per attempt
   * (in `callDurableObject`), backoff on failures, and a longer one, off the retry budget, when the
   * receiver is overloaded. A row leaves the outbox when it is delivered or given up.
   */
  async #deliverOne({ id, delivery }: OutboxRow) {
    const { binding, name, event, envelope } = delivery;
    const target = `${binding}/${name}`;
    const namespace = this.#env[binding];
    if (!isReceivers(namespace)) return this.#deadLetter(delivery, `Unknown binding ${binding}`, id);

    const exit = await Effect.runPromiseExit(
      callDurableObject(
        () => namespace.getByName(name),
        (stub) => stub.send(event, envelope),
      ),
    );

    const { sql } = this.#ctx.storage;
    const actor = this.#logic.id;
    const traced = { messageId: envelope.messageId, ...(envelope.traceId ? { traceId: envelope.traceId } : {}) };
    if (Exit.isSuccess(exit)) {
      const result = exit.value;
      if (!result.ok) return this.#deadLetter(delivery, `Rejected by ${target}: ${result.error}`, id);
      // Journaled as `sent` with the transition that queued it; the receiver journals its arrival.
      // If the object stops before this delete, the retry is a duplicate the receiver drops.
      await this.#exclusive(async () => {
        sql.exec(`DELETE FROM ${OUTBOX_TABLE} WHERE id = ?`, id);
        this.#commit(id);
      });
      return;
    }

    const error = exit.cause.reasons.find((r) => r._tag === "Fail")?.error;
    if (error?.kind === "overloaded") {
      // Retrying an overloaded object makes it worse: back off, off the retry budget.
      const giveUp = await this.#exclusive(async () => {
        const row = this.#row(id);
        if (!row) return false;
        const count = row.overloads + 1;
        if (count > OVERLOAD_LIMIT) return true;
        const delay = Math.round(Math.min(60_000, 1_000 * 2 ** count) * (0.5 + Math.random() / 2));
        sql.exec(`UPDATE ${OUTBOX_TABLE} SET due = ?, overloads = ? WHERE id = ?`, Date.now() + delay, count, id);
        this.#record({ kind: "retrying", actor, event, from: null, to: null, source: this.#self, target, ...traced, detail: `Overloaded; retry in ${Math.round(delay)} ms` });
        await this.#save();
        this.#commit();
        return false;
      });
      if (giveUp) await this.#deadLetter(delivery, `${target} stayed overloaded`, id);
      return;
    }
    const message = error?.message ?? "Delivery failed";
    // Counted from the row as it is now, not as this run read it: another run may have tried too.
    const giveUp = await this.#exclusive(async () => {
      const row = this.#row(id);
      if (!row) return false;
      const attempt = row.attempts + 1;
      // Whole milliseconds: alarm times are integers.
      const delay = Math.round(Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (attempt - 1)) * (0.5 + Math.random() / 2));
      sql.exec(`UPDATE ${OUTBOX_TABLE} SET due = ?, attempts = ? WHERE id = ?`, Date.now() + delay, attempt, id);
      this.#record({ kind: "retrying", actor, event, from: null, to: null, source: this.#self, target, ...traced, detail: message });
      await this.#save();
      this.#commit();
      return attempt >= DELIVERY_ATTEMPTS;
    });
    if (giveUp) await this.#deadLetter(delivery, `Gave up: ${message}`, id);
  }

  /** Journal the failure, then hand it to the machine so the domain can compensate. */
  async #deadLetter({ binding, name, event, envelope }: Delivery, reason: string, rowId?: string): Promise<undefined> {
    const target = `${binding}/${name}`;
    // The failure, and whatever the machine does about it, stay in the message's trace.
    await this.#exclusive(() =>
      this.#inTrace(envelope.traceId ?? envelope.messageId, undefined, async () => {
        // Delivered, or given up, by an overlapping run in the meantime: nothing to report.
        if (rowId && (!this.#row(rowId) || this.#dropped.has(rowId))) return;
        this.#deadLetters++;
        this.#record({ kind: "dead-letter", actor: this.#logic.id, event, from: null, to: null, source: this.#self, target, messageId: envelope.messageId, detail: reason });
        // The row leaves the outbox in the same transaction as the turn that handles its failure.
        if (rowId) this.#dropped.add(rowId);
        await this.#transact(() => this.#step({ type: "outbox.failed", target, eventType: event.type, event, reason }, "outbox"), rowId);
      }),
    );
    await this.#drain();
    return undefined;
  }

  // One turn at a time: `executeEffects` calls must not overlap.
  #exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#turn.then(async () => {
      this.#inTurn = true;
      try {
        const result = await fn();
        // Work that arrived while this turn waited on its last batch.
        if (this.#mailbox.length || this.#outgoing.length) this.#kick();
        return result;
      } finally {
        this.#inTurn = false;
      }
    });
    this.#turn = run.catch(() => {});
    return run;
  }

  /** Commit work that arrived outside a turn: a live child moved, or a child reported up. */
  #kick() {
    if (this.#kicked) return;
    this.#kicked = true;
    // What a child reported up after its turn ended (an invoked promise) carries the child's trace.
    this.#exclusive(() =>
      this.#inTrace(undefined, undefined, async () => {
        this.#kicked = false;
        if (this.#state) await this.#transact(async () => {});
      }),
    )
      .then(() => this.#drain())
      .catch((error: unknown) => console.error("DurableMachine: turn failed", error));
  }

  /**
   * Run a turn: process the events, then everything the children reported up,
   * and commit the result in one transaction. A failed turn commits nothing and
   * reboots from the last checkpoint.
   */
  async #transact(body: () => Promise<void>, settled?: string) {
    try {
      await body();
      await this.#settle();
    } catch (error) {
      await this.#boot();
      throw error;
    }
    // A failed save reboots by itself.
    await this.#save();
    this.#commit(settled);
  }

  async #step(event: AnyEvent, source?: string) {
    const durable = this.#durable!;
    this.#source = source;
    this.#anchor = undefined;
    try {
      const [state, effects] = durable.transition(this.#state as SnapshotFrom<TLogic>, event as EventFromLogic<TLogic>);
      this.#state = state;
      await durable.executeEffects(effects);
    } finally {
      this.#source = undefined;
      this.#anchor = undefined;
    }
  }

  async #settle() {
    const turn = this.#trace;
    try {
      for (let next = this.#mailbox.shift(); next; next = this.#mailbox.shift()) {
        this.#trace = next.traceId ?? turn;
        await this.#step(next.event, next.source);
      }
    } finally {
      this.#trace = turn;
    }
  }

  async #fireTimers() {
    const durable = this.#durable!;
    const due = [...this.#timers].filter(([, t]) => t.at <= Date.now()).sort(([, a], [, b]) => a.at - b.at);
    for (const [key, { address, timer, traceId }] of due) {
      // An earlier firing may have canceled it.
      if (!this.#timers.delete(key)) continue;
      const event = { type: "xstate.timer", ...timer } as AnyEvent;
      const owner = this.#names.get(address) ?? address;
      // A timer fires in the trace that set it, or in none.
      this.#trace = traceId;
      if (address === durable.rootAddress) {
        await this.#step(event, owner);
        continue;
      }
      const ref = durable.getActorRef(this.#state as SnapshotFrom<TLogic>, address);
      // The child is gone: its timer is stale.
      if (!ref) continue;
      this.#source = owner;
      try {
        deliverEvent(ref, ref, event);
      } finally {
        this.#source = undefined;
      }
      await this.#settle();
    }
  }

  async #boot() {
    const generation = ++this.#generation;
    this.#retire();
    const live = () => generation === this.#generation;
    const { kv } = this.lifecycle.storage;
    const saved = kv.get<Saved | Legacy>(STORAGE_KEY);
    // Journals from older versions (a table, or inline in the checkpoint) move into the log once.
    const head = await this.#log.open(saved?.journal, Boolean(saved));
    this.#names.clear();
    this.#lastSnapshot.clear();
    this.#mailbox = [];
    this.#outgoing = [];
    this.#timers = new Map(Object.entries(saved && "timers" in saved ? saved.timers : {}));
    this.#childTraces = new Map(Object.entries(saved && "traces" in saved ? (saved.traces ?? {}) : {}));
    // What the alarms are set for isn't known after a start or a failed save: the next save sets them again.
    this.#wakeAt = undefined;
    this.#deliverAt = undefined;
    this.#expireAt = undefined;
    this.#dropped.clear();
    this.#journal = await this.#log.recent(this.#options.journalSize ?? 120);
    this.#fresh = [];
    this.#seq = head.seq;
    this.#doc = head.doc;
    this.#inbox = saved?.inbox ?? [];
    this.#deadLetters = saved?.deadLetters ?? 0;
    this.#clock = kv.get<ClockSettings>(CLOCK_KEY) ?? this.#clock;
    const logic = this.#logic;
    const durable = createDurable(logic, this.#adapter(live), {
      captureRootEvents: false,
      inspect: (event) => live() && this.#onInspect(event as unknown as InspectionLike),
    });
    this.#durable = durable;
    const { createdBy } = this.#options;
    const input = saved ? undefined : createdBy ? (this.#creating ?? kv.get<{ input: unknown }>(INPUT_KEY))?.input : this.#options.input?.(this.lifecycle.name);
    this.#state = undefined;
    // Created by an event that hasn't arrived yet.
    if (!saved && createdBy && input === undefined) return;
    this.#restoring = Boolean(saved);
    try {
      const [state, effects] = saved
        ? durable.restore("checkpoint" in saved ? saved.checkpoint : (saved.snapshot as never))
        : (durable.initialTransition as (input: unknown) => ReturnType<typeof durable.restore>).call(durable, input);
      this.#state = state;
      this.#lastSnapshot.set(durable.rootAddress, state);
      if (saved) {
        const { value, status } = state as { value?: unknown; status: string };
        this.#record({ kind: "restored", actor: logic.id, event: { type: "xstate.init" }, from: null, to: value ?? status, source: "external" });
      }
      await durable.executeEffects(effects);
    } finally {
      this.#restoring = false;
      this.#anchor = undefined;
    }
    await this.#settle();
  }

  /** Stop the previous execution's live children so nothing they do lands in this one. */
  #retire() {
    const children = (this.#state as { children?: Record<string, AnyActor | undefined> } | undefined)?.children;
    for (const child of Object.values(children ?? {})) {
      try {
        if (child) stopActor(child);
      } catch {}
    }
  }

  /** The Durable Object side of `createDurable`. Every operation records an intent and returns: accepted. */
  #adapter(live: () => boolean): DurableExecutionAdapter<TLogic> {
    const keyOf = (source: AnyActor, timer: TimerKey) => `${source.address}:${JSON.stringify(timer)}`;
    return {
      // Root actions only: `deliver()` inside one journals `sent` after the root's transition.
      executeAction: (action, _metadata, runtime) => {
        this.#acting = true;
        try {
          return action.exec(runtime);
        } finally {
          this.#acting = false;
        }
      },
      // The host drives the loop and never parks in it.
      waitForEvent: () => new Promise(() => {}),
      enqueueRootEvent: (source, event) => {
        if (!live()) return;
        const traceId = this.#trace ?? (source && this.#childTraces.get(source.address));
        this.#mailbox.push({ event, source: source && (this.#names.get(source.address) ?? source.id), traceId });
        if (!this.#inTurn) this.#kick();
      },
      scheduleTimer: (source, timer, delay) => {
        if (!live()) return;
        const key = keyOf(source, timer);
        // A restored timer keeps the deadline already accepted.
        if (this.#timers.has(key)) return;
        const traceId = this.#trace ?? this.#childTraces.get(source.address);
        this.#timers.set(key, { address: source.address, timer, at: Date.now() + delay, ...(traceId ? { traceId } : {}) });
      },
      cancelTimer: (source, timer) => {
        if (live()) this.#timers.delete(keyOf(source, timer));
      },
      cancelAllTimers: (source) => {
        if (!live()) return;
        for (const [key, { address }] of this.#timers) if (address === source.address) this.#timers.delete(key);
      },
      deadLetter: (source, target, event, reason, detail) => {
        if (live()) this.#onRejected(source, target, event as AnyEvent, reason, detail);
      },
    };
  }

  #nameOf(ref: RefLike) {
    return this.#names.get(ref.address) ?? (ref.address === this.#durable?.rootAddress ? this.#logic.id : ref.id);
  }

  #onInspect(event: InspectionLike) {
    const ref = event.actorRef;
    if (event.type === "@xstate.actor") {
      this.#names.set(ref.address, ref.address === this.#durable?.rootAddress ? this.#logic.id : ref.id);
      // A child started in a turn belongs to its trace. Restored children keep the saved one.
      if (this.#trace && ref.address !== this.#durable?.rootAddress) this.#childTraces.set(ref.address, this.#trace);
      return;
    }
    if (event.type !== "@xstate.transition" || !event.event || !event.snapshot) return;
    // Only machines are journaled; invoked promises show up through their parent's done/error events.
    if (!("value" in (event.snapshot as object))) return;
    const actor = this.#nameOf(ref);
    const previous = this.#lastSnapshot.get(ref.address) as { value?: unknown; status?: unknown; context?: unknown } | undefined;
    this.#lastSnapshot.set(ref.address, event.snapshot);
    const valueOf = (s: { value?: unknown; status?: unknown } | undefined) => (s ? (s.value ?? s.status) : null);
    // A timer firing journals the event it delivers (`xstate.after`, `xstate.timeout.state`).
    const fired = event.event.type === "xstate.timer" ? (event.event as { event?: AnyEvent }).event : undefined;
    const journaled = fired ?? event.event;
    const type = journaled.type;
    const unhandled = previous === event.snapshot;
    if (type === "xstate.snapshot.actor" || (unhandled && type.startsWith("xstate."))) return;
    const kind = this.#restoring && type === "xstate.init" ? "restored" : unhandled ? "unhandled" : "transition";
    const traceId = this.#trace ?? this.#childTraces.get(ref.address);
    const entry = this.#record({
      ...(traceId ? { traceId } : {}),
      kind,
      actor,
      event: journaled,
      from: valueOf(previous),
      to: valueOf(event.snapshot),
      source: event.sourceRef ? this.#nameOf(event.sourceRef) : (this.#source ?? "external"),
      // Without the snapshot before it (a child's first move after a wake) there's nothing to compare.
      ...(kind === "transition" && (previous || type === "xstate.init") ? { changes: contextChanges(previous?.context, (event.snapshot as { context?: unknown }).context) } : {}),
    });
    if (kind === "transition" || kind === "restored") this.#moved(entry, actor, ref, event.snapshot as { value?: unknown; status?: string; context?: unknown });
    if (ref.address === this.#durable?.rootAddress) this.#anchor = entry;
    if (unhandled) this.#unhandled.set(event.event, entry);
    // A live child moved outside a turn: commit it.
    if (!this.#inTurn) this.#kick();
  }

  /** Move `actor` in the running doc, and remember the doc after `entry` for its undo patch. */
  #moved(entry: JournalEntry, actor: string, ref: RefLike, snapshot: { value?: unknown; status?: string; context?: unknown }) {
    const isRoot = ref.address === this.#durable?.rootAddress;
    const known = isRoot ? this.#doc.root : this.#doc.children[actor];
    const view: ActorView = {
      id: actor,
      src: known?.src ?? (isRoot ? this.#logic.id : typeof ref.src === "string" ? ref.src : actor),
      value: toJSON(snapshot.value ?? null),
      status: snapshot.status ?? "active",
      context: toJSON((snapshot.context ?? {}) as Record<string, unknown>),
    };
    this.#doc = isRoot ? { ...this.#doc, root: view } : { ...this.#doc, children: { ...this.#doc.children, [actor]: view } };
    this.#docAfter.set(entry, this.#doc);
  }

  #onRejected(source: AnyActor | undefined, target: AnyActor | undefined, event: AnyEvent, reason: string, detail?: DeadLetterDetail) {
    const issues = detail?.issues
      ?.map((issue) => {
        const path = issue.path?.map((p) => String(typeof p === "object" ? p.key : p)).join(".");
        return path ? `${path}: ${issue.message}` : issue.message;
      })
      .join("; ");
    this.#rejection = `${reason}${issues ? `: ${issues}` : ""}`;
    // A rejected event leaves the snapshot unchanged, which inspection reports as unhandled.
    const unhandled = this.#unhandled.get(event);
    const index = unhandled ? this.#fresh.indexOf(unhandled) : -1;
    if (index >= 0) {
      // Seqs have no gaps (the journal finds an entry by its seq): close the one this leaves.
      this.#fresh.splice(index, 1);
      for (const e of this.#fresh.slice(index)) e.seq--;
      this.#seq--;
    }
    this.#record({
      kind: "rejected",
      actor: target ? this.#nameOf(target) : (detail?.targetId ?? this.#logic.id),
      event,
      from: null,
      to: null,
      source: source ? this.#nameOf(source) : (this.#source ?? "external"),
      detail: this.#rejection,
    });
  }

  #record(entry: Omit<JournalEntry, "seq" | "at">) {
    // Rows recorded outside a turn have no trace unless their caller passes one.
    const traceId = entry.traceId ?? this.#trace;
    // The incoming message's id goes on the rows from its sender: the transition it caused, or a duplicate.
    const messageId = entry.messageId ?? (this.#incoming && entry.source === this.#incoming.from ? this.#incoming.messageId : undefined);
    const recorded: JournalEntry = {
      ...entry,
      event: toJSON(entry.event),
      ...(messageId ? { messageId } : {}),
      ...(traceId ? { traceId } : {}),
      seq: ++this.#seq,
      at: Date.now(),
    };
    this.#fresh.push(recorded);
    return recorded;
  }

  /** A message the running root action queued: right after the transition, before what its other effects caused. */
  #recordSent(event: AnyEvent, target: string, messageId: string, traceId: string) {
    const entry = this.#record({ kind: "sent", actor: this.#logic.id, event, from: null, to: null, source: this.#self, target, messageId, traceId });
    const anchor = this.#acting ? this.#anchor : undefined;
    const at = anchor ? this.#fresh.indexOf(anchor) : -1;
    if (!anchor || at < 0) return;
    this.#fresh.pop();
    this.#fresh.splice(at + 1, 0, entry);
    // The transition whose action queued it; a later `sent` from the same action points at it too.
    const cause = anchor.kind === "sent" ? this.#causes.get(anchor) : anchor;
    if (cause) this.#causes.set(entry, cause);
    this.#anchor = entry;
    // Unsaved entries can still be renumbered, so `seq` keeps journal order.
    let seq = anchor.seq;
    for (const e of this.#fresh.slice(at + 1)) e.seq = ++seq;
  }

  /**
   * Checkpoint, journal entries, inbox, outbox rows and the `wake` and `deliver` alarms, in one
   * SQLite transaction. The journal append and the alarms are awaited inside it, so a failure in
   * any of them rolls the rest back too.
   * A failed save reboots from the last checkpoint, then throws.
   */
  async #save() {
    if (!this.#durable || !this.#state) return;
    const state = this.#state as SnapshotFrom<TLogic>;
    const checkpoint = this.#durable.checkpoint(state);
    const { kv } = this.lifecycle.storage;
    const entries = this.#undoable(this.#actors(checkpoint));
    const outgoing = this.#outgoing.splice(0);
    // Children that stopped don't need their trace any more.
    const traces = Object.fromEntries([...this.#childTraces].filter(([address]) => this.#durable!.getActorRef(state, address)));
    let head: JournalHead | undefined;
    try {
      await this.lifecycle.storage.transaction(async () => {
        kv.put(STORAGE_KEY, {
          checkpoint,
          timers: Object.fromEntries(this.#timers),
          traces,
          seq: this.#seq,
          inbox: this.#inbox,
          deadLetters: this.#deadLetters,
        } satisfies Saved);
        if (this.#creating) kv.put(INPUT_KEY, this.#creating);
        const { sql } = this.#ctx.storage;
        for (const { id, delivery, time } of outgoing) {
          sql.exec(`INSERT OR IGNORE INTO ${OUTBOX_TABLE} (id, delivery, due) VALUES (?, ?, ?)`, id, JSON.stringify(delivery), time);
        }
        for (const id of this.#dropped) sql.exec(`DELETE FROM ${OUTBOX_TABLE} WHERE id = ?`, id);
        if (entries.length) head = await this.#log.append(entries, this.#doc);
        await this.#armWake(checkpoint);
        await this.#armDeliver();
        await this.#armExpire(state);
      });
    } catch (error) {
      this.#log.reload();
      await this.#boot();
      throw error;
    }
    this.#childTraces = new Map(Object.entries(traces));
    this.#dropped.clear();
    if (head) this.#log.adopt(head);
    for (const { id, delivery, parked } of outgoing) {
      if (parked) this.#pending.push(this.#park({ token: id, to: `${delivery.binding}/${delivery.name}`, eventType: delivery.event.type }));
    }
    if (this.#options.wideEvents !== false) for (const e of entries) console.log(wideEvent(this.#self, e));
    this.#journal.push(...this.#fresh.splice(0));
    const max = this.#options.journalSize ?? 120;
    if (this.#journal.length > max) this.#journal.splice(0, this.#journal.length - max);
  }

  /**
   * Finish the unsaved entries: each `sent` gets its cause's final seq, and each entry the undo
   * patch from the state after it back to the one before. The last entry ends at the checkpoint,
   * so anything the running doc missed (a child that stopped, say) is undone with it.
   */
  #undoable(actors: ActorView[]): JournalEntry[] {
    const entries = this.#fresh;
    if (!entries.length) return entries;
    const final = docOf(actors);
    let before = this.#log.head.doc;
    entries.forEach((e, i) => {
      const cause = this.#causes.get(e);
      if (cause) e.cause = cause.seq;
      const after = i === entries.length - 1 ? final : (this.#docAfter.get(e) ?? before);
      e.undo = diff(after, before);
      before = after;
    });
    this.#doc = final;
    return entries;
  }

  /**
   * Push what changed since the last frame: new journal entries and changed actors.
   * `settled`: an outbox row that just left, so the frame goes out even with nothing else new,
   * for clients to drop it from the outbox.
   */
  #commit(settled?: string) {
    if (!this.#state) return;
    const entries = this.#journal.filter((e) => e.seq > this.#sentSeq);
    const actors = this.#actors();
    const changed = actors.filter((a) => this.#prints.get(a.id) !== JSON.stringify(a));
    const live = new Set(actors.map((a) => a.id));
    const removed = [...this.#prints.keys()].filter((id) => !live.has(id));
    if (!entries.length && !changed.length && !removed.length && settled === undefined) return;
    this.#markSent(actors);
    this.#broadcast(
      JSON.stringify({
        type: "xstate.commit",
        entries: forClients(entries),
        actors: changed,
        removed,
        outbox: this.#outbox().filter((o) => o.id !== settled),
        deadLetters: this.#deadLetters,
      } satisfies MachineCommit),
    );
  }

  #markSent(actors = this.#actors()) {
    // Entries not saved yet go out with the next commit.
    const [unsaved] = this.#fresh;
    this.#sentSeq = unsaved ? unsaved.seq - 1 : this.#seq;
    this.#prints = new Map(actors.map((a) => [a.id, JSON.stringify(a)]));
  }

  /** Set the `wake` alarm for the earliest timer. Call it inside the save's transaction. */
  async #armWake(checkpoint: DurableCheckpoint) {
    let due: number | undefined;
    for (const { at } of this.#timers.values()) due = due === undefined ? at : Math.min(due, at);
    if (invoking(checkpoint)) {
      // Nothing else wakes an evicted object whose child was still running. Keep a wake
      // already armed sooner, so saves don't keep pushing it back.
      const resume = Date.now() + RESUME_MS;
      const armed = this.#wakeAt !== undefined && this.#wakeAt <= resume ? this.#wakeAt : resume;
      due = due === undefined ? armed : Math.min(due, armed);
    }
    // No timers: an alarm already set finds nothing due and does nothing.
    if (due === undefined || due === this.#wakeAt) return;
    this.#wakeAt = due;
    await this.#alarms.wake(due);
  }

  async #drain() {
    while (this.#pending.length) await Promise.all(this.#pending.splice(0));
  }

  #value() {
    return (this.#state as { value?: unknown }).value;
  }

  #actors(checkpoint?: DurableCheckpoint): ActorView[] {
    if (!this.#state) return [];
    const persisted = toJSON((checkpoint ?? this.#durable!.checkpoint(this.#state as SnapshotFrom<TLogic>)).snapshot) as unknown as PersistedLike;
    const root: ActorView = {
      id: this.#logic.id,
      src: this.#logic.id,
      value: persisted.value,
      status: persisted.status,
      context: persisted.context ?? {},
    };
    const children = Object.entries(persisted.children ?? {}).map(([id, child]) => ({
      id,
      src: child.src ?? id,
      value: child.snapshot?.value ?? null,
      status: child.snapshot?.status ?? "active",
      context: child.snapshot?.context ?? {},
    }));
    return [root, ...children];
  }

  #outbox(): OutboxItem[] {
    return this.#rows().map(({ id, delivery: { binding, name, event }, due, attempts, overloads }) => ({
      id,
      to: `${binding}/${name}`,
      event,
      due,
      attempts: attempts + overloads,
    }));
  }

  #view(): MachineView {
    const [root, ...children] = this.#actors();
    return {
      name: this.lifecycle.name,
      className: this.lifecycle.className,
      machineId: this.#logic.id,
      definitions: this.#definitions,
      root: root!,
      children,
      journal: forClients(this.#journal),
      outbox: this.#outbox(),
      deadLetters: this.#deadLetters,
    };
  }
}

/** What MachineCallables needs: neither method depends on the machine's types. */
type ClientSurface = Pick<DurableMachine<AnyStateMachine>, "sendFromClient" | "history">;

/** The client-callable surface: WebSocket clients may send allowed events and page back through the journal. */
export class MachineCallables extends RpcTarget {
  readonly #machine: ClientSurface;

  constructor(machine: ClientSurface) {
    super();
    this.#machine = machine;
  }

  send(event: AnyEvent): Promise<SendResult> {
    return this.#machine.sendFromClient(event);
  }

  /** Entries older than the ones the client has, for scrolling back through the whole history. */
  history(request?: HistoryRequest): Promise<JournalEntry[]> {
    return this.#machine.history(request);
  }

  /** The object as it was right after journal entry `seq`, rebuilt on the server; null once that's no longer possible. */
  async at(seq: number): Promise<ObjectState | null> {
    return (await this.#machine.history.at(seq)) ?? null;
  }
}

type RefLike = { id: string; address: string; src?: unknown };

type InspectionLike = {
  type: string;
  actorRef: RefLike;
  event?: AnyEvent;
  snapshot?: unknown;
  sourceRef?: RefLike;
};

type PersistedLike = {
  value: unknown;
  status: string;
  context?: Record<string, unknown>;
  children?: Record<string, { src?: string; snapshot?: PersistedLike }>;
};

/** A trace id from outside: a non-empty string of at most 128 characters, else none. */
function validTrace(id: unknown): string | undefined {
  return typeof id === "string" && id.length > 0 && id.length <= 128 ? id : undefined;
}

/** Actors as the journal's undo patches address them: children keyed by id. */
function docOf([root, ...children]: ActorView[]): JournalDoc {
  return { root: root ?? null, children: Object.fromEntries(children.map((c) => [c.id, c])) };
}

/** Whether an invoked promise or callback is still running. Machine children are restored with their timers. */
function invoking(checkpoint: DurableCheckpoint) {
  const { children } = checkpoint.snapshot as unknown as PersistedLike;
  return Object.values(children ?? {}).some(({ snapshot }) => snapshot?.status === "active" && snapshot.value === undefined);
}

/** The top-level context keys that differ, with their old and new values. A missing side means the key wasn't there. */
function contextChanges(before: unknown, after: unknown): NonNullable<JournalEntry["changes"]> {
  const a = toJSON((before ?? {}) as Record<string, unknown>);
  const b = toJSON((after ?? {}) as Record<string, unknown>);
  const changes: Record<string, { before?: unknown; after?: unknown }> = {};
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (JSON.stringify(a[key]) === JSON.stringify(b[key])) continue;
    changes[key] = { ...(key in a ? { before: a[key] } : {}), ...(key in b ? { after: b[key] } : {}) };
  }
  return changes;
}

function toJSON<T>(value: T): T {
  return JSON.parse(JSON.stringify(value ?? null)) as T;
}

import { Durability, NonRetryableError, type DurableCall, type DurableOperation } from "durability";
import { Effect, Semaphore } from "effect";
import { createAsyncLogic, type AnyActorLogic } from "xstate";

/** What an operation's `run` gets for one attempt. */
export type OperationCall<TInput> = {
  input: TInput;
  /**
   * Send this to the service as its idempotency key. It is the same on every try of the same
   * piece of work, so a try that timed out after the service acted is answered, not repeated.
   */
  idempotencyKey: string;
  /** This try's durable operation id. A new try gets a new one; a restart reads the same one back. */
  operationId: string;
  /** Attempt within this try, from 1. Retry and logging context; never a "first run" gate. */
  attempt: number;
  /**
   * Aborts when the attempt times out or the object stops. Pass it to every call `run` makes
   * (`fetch(url, { signal })`): a Promise `run` that ignores it keeps going after its timeout,
   * outside its concurrency permit, and can overlap the next try (a provider may answer 409).
   */
  signal: AbortSignal;
  /**
   * Wait for the debugger clock (`machine.hold`). The attempt's timeout doesn't run while it
   * waits, so a paused clock doesn't fail the call.
   */
  hold: (to: string, eventType: string) => Promise<void>;
};

/**
 * An invoked actor that runs as a `durability` operation, so its result survives eviction.
 *
 * Two ids, on purpose:
 * - `idempotencyKey` names the work for the service. It stays the same across tries, so a
 *   charge that went through but timed out isn't taken twice. It is required: only the caller
 *   knows what one piece of work is (one charge attempt, one refund of one charge).
 * - `operationId` names one try for this object (`<idempotencyKey>:<input.try ?? 0>` by
 *   default). Each try is a new operation, so the machine owns retries and shows them as
 *   transitions, and a restarted child reads its try's result back instead of running again.
 *   A stored result is final: invoking the same id again returns it.
 */
export type Operation<TInput, TOutput, TError = unknown> = {
  /** One attempt. Return an Effect (preferred) or a Promise. */
  run: (call: OperationCall<TInput>) => Effect.Effect<TOutput, TError> | Promise<TOutput>;
  /**
   * `epoch` changes on every `reset()` (it is `"0"` until the first one). Put it in the key, so
   * a reset object that does the same work again isn't answered with the provider's old result.
   */
  idempotencyKey: (input: TInput, objectId: string, run: { epoch: string }) => string;
  /** Defaults to `<idempotencyKey>:<input.try ?? 0>`. */
  operationId?: (input: TInput, idempotencyKey: string) => string;
  /**
   * Milliseconds an attempt may take, not counting `hold`. Past it, the attempt is aborted and
   * fails with an `OperationTimeout` error. Defaults to 5 minutes.
   */
  timeoutMs?: number;
  /**
   * Attempts per try, timeouts included. Defaults to 1: the machine sees every failure and
   * decides, as a transition. Two more attempts are kept for attempts an eviction cut off: a
   * restarted object runs the try again, with the same idempotency key.
   */
  retries?: number;
  /** Errors worth another attempt within the try (when `retries` > 1). Defaults to all. */
  retryable?: (error: TError) => boolean;
  /**
   * How many of these may run at once in this object (an Effect semaphore). The permit is taken
   * before the attempt's timeout starts, and returned when the attempt ends; a Promise `run`
   * that ignores `signal` can outlive it.
   */
  concurrency?: number;
  /**
   * For reads only, never for effects such as a charge: when a try fails (and `when` agrees),
   * finish with the last result for the same idempotency key, else with `value`.
   */
  fallback?: { value: TOutput; when?: (error: { name: string; message: string }) => boolean };
};

export type AnyOperation = Operation<any, any, any>;

/** The failure of an attempt that ran past `timeoutMs`. Its outcome at the service is unknown. */
export class OperationTimeoutError extends NonRetryableError {
  constructor(operationId: string, ms: number) {
    super(`operation_timeout: ${operationId} took longer than ${ms} ms`);
    this.name = "OperationTimeout";
  }
}

/** Ends a try: the machine handles it. Keeps the error's `_tag` (or name) for `getResult`. */
class Terminal extends NonRetryableError {
  constructor(error: unknown) {
    super(error instanceof Error ? error.message : String(error));
    const tag = (error as { _tag?: unknown; name?: unknown } | null)?._tag ?? (error as { name?: unknown } | null)?.name;
    this.name = typeof tag === "string" ? tag : "Error";
  }
}

const LAST_PREFIX = "xstate:last:";
const EPOCH_KEY = "xstate:epoch";
/** Attempts kept, on top of `retries`, for attempts an eviction cut off. */
const INTERRUPTED_ATTEMPTS = 2;
const DEFAULT_TIMEOUT_MS = 5 * 60_000;
/** The scheduler's own limit: far past `timeoutMs`, so a held (paused) attempt isn't cut off. */
const SCHEDULER_TIMEOUT_MS = 60 * 60_000;

type Result = Awaited<ReturnType<DurableOperation<(call: DurableCall<unknown>) => unknown>["getResult"]>>;
type Hold = (operation: string, eventType: string) => Promise<void>;

/** The operations of one machine, on the scheduler its alarms use. */
export class MachineOperations {
  readonly #durability: Durability<Record<string, (call: DurableCall<unknown>) => Promise<unknown>>>;
  readonly #ctx: DurableObjectState;
  readonly #specs: Record<string, AnyOperation>;
  readonly #objectId: () => string;
  readonly #hold: Hold;
  readonly #limits = new Map<string, Semaphore.Semaphore>();

  constructor(ctx: DurableObjectState, specs: Record<string, AnyOperation>, objectId: () => string, hold: Hold) {
    this.#ctx = ctx;
    this.#specs = specs;
    this.#objectId = objectId;
    this.#hold = hold;
    for (const [name, { concurrency }] of Object.entries(specs)) {
      if (concurrency !== undefined) this.#limits.set(name, Semaphore.makeUnsafe(concurrency));
    }
    const handlers = Object.fromEntries(Object.keys(specs).map((name) => [name, (call: DurableCall<unknown>) => this.#attempt(name, call)]));
    this.#durability = new Durability({
      context: ctx,
      channel: "durable-machines",
      handlers,
      // Timeouts are `#attempt`'s, so they count against `retries` and the machine sees them.
      attemptTimeoutMs: SCHEDULER_TIMEOUT_MS,
      methods: Object.fromEntries(Object.entries(specs).map(([name, { retries = 1 }]) => [name, { retries: { maxAttempts: retries + INTERRUPTED_ATTEMPTS } }])),
    });
  }

  /** One actor per operation, for `logic.provide({ actors })`. */
  actors(): Record<string, AnyActorLogic> {
    return Object.fromEntries(Object.keys(this.#specs).map((name) => [name, createAsyncLogic({ run: ({ input, signal }) => this.#invoke(name, input, signal) })]));
  }

  /**
   * For `reset()`: forget every operation and last-known value, and start a new epoch. It is
   * random, not a count, so it is new even after `deleteAll()` cleared the last one.
   */
  async reset() {
    await this.#durability.purgeBefore(Date.now() + 1);
    const { kv } = this.#ctx.storage;
    for (const [key] of kv.list({ prefix: LAST_PREFIX })) kv.delete(key);
    kv.put(EPOCH_KEY, crypto.randomUUID().slice(0, 8));
  }

  #ids(name: string, input: unknown) {
    const spec = this.#specs[name]!;
    const epoch = this.#ctx.storage.kv.get<string>(EPOCH_KEY) ?? "0";
    const idempotencyKey = spec.idempotencyKey(input, this.#objectId(), { epoch });
    const tried = (input as { try?: unknown } | null)?.try;
    const operationId = spec.operationId?.(input, idempotencyKey) ?? `${idempotencyKey}:${typeof tried === "number" ? tried : 0}`;
    return { idempotencyKey, operationId };
  }

  /**
   * The durable handler: one attempt of `run`. It takes the object's permit for the operation
   * first, then runs with its own timeout, which stops while the attempt holds for the clock.
   */
  async #attempt(name: string, { payload, attempt, signal }: DurableCall<unknown>) {
    const spec = this.#specs[name]!;
    const { idempotencyKey, operationId } = this.#ids(name, payload);
    const ms = spec.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const controller = new AbortController();
    const stop = () => controller.abort(signal.reason);
    signal.addEventListener("abort", stop);
    // The time left, so a hold pauses the timeout instead of restarting it.
    let left = ms;
    let timer: { id: ReturnType<typeof setTimeout>; at: number } | undefined;
    let ended = false;
    const start = () => {
      if (ended || timer || controller.signal.aborted) return;
      timer = { id: setTimeout(() => controller.abort(new OperationTimeoutError(operationId, ms)), left), at: Date.now() };
    };
    const pause = () => {
      if (!timer) return;
      clearTimeout(timer.id);
      left = Math.max(0, left - (Date.now() - timer.at));
      timer = undefined;
    };
    const hold = async (to: string, eventType: string) => {
      pause();
      try {
        await this.#hold(to, eventType);
      } finally {
        start();
      }
    };
    const run = Effect.suspend(() => {
      start();
      const result = spec.run({ input: payload, idempotencyKey, operationId, attempt, signal: controller.signal, hold });
      return Effect.isEffect(result) ? result : Effect.tryPromise({ try: () => result, catch: (error) => error });
    });
    const limit = this.#limits.get(name);
    try {
      return await Effect.runPromise(limit ? Semaphore.withPermits(limit, 1)(run) : run, { signal: controller.signal });
    } catch (error) {
      const reason: unknown = controller.signal.reason;
      // A timeout counts against `retries` like any failure; the last one is the machine's.
      if (reason instanceof OperationTimeoutError) throw attempt >= (spec.retries ?? 1) ? reason : new Error(reason.message);
      // The object stopped: let the scheduler run the try again (a spare attempt).
      if (signal.aborted) throw error;
      const retryable = spec.retryable?.(error) ?? true;
      // Out of `retries`: the failure is the machine's to handle now, not the scheduler's.
      if (!retryable || attempt >= (spec.retries ?? 1)) throw new Terminal(error);
      throw error;
    } finally {
      ended = true;
      pause();
      signal.removeEventListener("abort", stop);
    }
  }

  /**
   * Register this try (a no-op when it is already registered, as after a restart), then wait
   * for its result. If the machine stops the actor first (it left the state), the operation
   * still runs to the end in the scheduler: durability can't cancel one operation. Its effect
   * then needs the domain's compensation, as any effect whose answer comes too late.
   */
  async #invoke(name: string, input: unknown, signal: AbortSignal) {
    const { idempotencyKey, operationId } = this.#ids(name, input);
    const operation = this.#durability[name] as DurableOperation<(call: DurableCall<unknown>) => unknown>;
    await operation({ id: operationId, payload: input });
    if (!this.#specs[name]!.operationId) this.#forgetEarlierTries(idempotencyKey, operationId);
    const result = await this.#settled(operation, operationId, signal);
    const kv = this.#ctx.storage.kv;
    const lastKey = `${LAST_PREFIX}${name}:${idempotencyKey}`;
    if (result.status === "completed") {
      if (this.#specs[name]!.fallback) kv.put(lastKey, result.result);
      return result.result;
    }
    if (result.status !== "failed") throw new Error(`${operationId}: ${result.status}`);
    const fallback = this.#specs[name]!.fallback;
    if (fallback && (fallback.when?.(result.error) ?? true)) {
      const last = kv.get(lastKey);
      console.warn(`DurableMachine: ${operationId} failed (${result.error.message}); using the ${last === undefined ? "default" : "last known"} value`);
      return last === undefined ? fallback.value : last;
    }
    throw Object.assign(new Error(result.error.message), { name: result.error.name });
  }

  /**
   * A new try means the machine is done with the earlier ones: drop their settled rows, so a
   * long run of retries doesn't pile them up. durability has no per-id delete, and its
   * `purgeBefore` would also cut off other running operations, so this deletes from its table.
   * Only default ids (`<key>:<n>`) are matched.
   */
  #forgetEarlierTries(idempotencyKey: string, operationId: string) {
    const prefix = `${idempotencyKey}:`;
    this.#ctx.storage.sql.exec(
      `DELETE FROM durability_calls WHERE channel = 'durable-machines' AND status != 'pending' AND id != ?
         AND substr(id, 1, ?) = ? AND substr(id, ?) NOT GLOB '*[^0-9]*'`,
      operationId,
      prefix.length,
      prefix,
      prefix.length + 1,
    );
  }

  async #settled(operation: DurableOperation<(call: DurableCall<unknown>) => unknown>, id: string, signal: AbortSignal): Promise<Result> {
    for (;;) {
      const result = await operation.getResult(id);
      if (result.status === "completed" || result.status === "failed") return result;
      if (signal.aborted) throw signal.reason;
      // Lifecycle events are best-effort, so look again every second too.
      await new Promise<void>((resolve) => {
        const done = () => {
          off();
          clearTimeout(timer);
          signal.removeEventListener("abort", done);
          resolve();
        };
        const off = this.#durability.lifecycle((event) => {
          if ("id" in event && event.id === id && event.type !== "attempt_started") done();
        });
        const timer = setTimeout(done, 1_000);
        signal.addEventListener("abort", done);
      });
    }
  }
}

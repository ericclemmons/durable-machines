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
  /** Attempt within this try, from 1, when `retries` is above 1. Never a "first run" gate. */
  attempt: number;
  /** Aborts when the attempt times out. */
  signal: AbortSignal;
};

/**
 * An invoked actor that runs as a `durability` operation, so its result survives eviction.
 *
 * Two ids, on purpose:
 * - `idempotencyKey` names the work for the service (`<service>:<objectId>` by default). It
 *   stays the same across tries, so a charge that went through but timed out isn't taken twice.
 * - `operationId` names one try for this object (`<idempotencyKey>:<try>` by default, where
 *   `try` is `input.try`). Each try is a new operation, so the machine owns retries and shows them
 *   as transitions, and a restarted child reads its try's result back instead of running again.
 */
export type Operation<TInput, TOutput> = {
  /** One attempt. Return an Effect (preferred) or a Promise. */
  run: (call: OperationCall<TInput>) => Effect.Effect<TOutput, unknown> | Promise<TOutput>;
  /** Defaults to `<name>:<objectId>`. */
  idempotencyKey?: (input: TInput, objectId: string) => string;
  /** Defaults to `<idempotencyKey>:<input.try ?? 0>`. */
  operationId?: (input: TInput, idempotencyKey: string) => string;
  /** Milliseconds before an attempt is aborted and counts as failed. Defaults to 5 minutes. */
  timeoutMs?: number;
  /**
   * Attempts per try when `run` fails or times out. Defaults to 1: the machine decides whether to
   * try again, and shows it. Two more attempts are kept for attempts an eviction cut off, which
   * count too: a restarted object runs the try again (with the same idempotency key).
   */
  retries?: number;
  /** How many of these may run at once in this object (an Effect semaphore). Defaults to no limit. */
  concurrency?: number;
  /**
   * When a try fails, finish with the last result this object got instead, or with `value` if
   * there is none. Without it, a failure is the actor's error.
   */
  fallback?: { value: TOutput };
};

export type AnyOperation = Operation<any, any>;

const LAST_PREFIX = "xstate:last:";
/** Attempts kept, on top of `retries`, for attempts an eviction cut off. */
const INTERRUPTED_ATTEMPTS = 2;

type Result = Awaited<ReturnType<DurableOperation<(call: DurableCall<unknown>) => unknown>["getResult"]>>;

/** The operations of one machine, on the scheduler its alarms use. */
export class MachineOperations {
  readonly #durability: Durability<Record<string, (call: DurableCall<unknown>) => Promise<unknown>>>;
  readonly #ctx: DurableObjectState;
  readonly #specs: Record<string, AnyOperation>;
  readonly #objectId: () => string;
  readonly #limits = new Map<string, Semaphore.Semaphore>();

  constructor(ctx: DurableObjectState, specs: Record<string, AnyOperation>, objectId: () => string) {
    this.#ctx = ctx;
    this.#specs = specs;
    this.#objectId = objectId;
    for (const [name, { concurrency }] of Object.entries(specs)) {
      if (concurrency !== undefined) this.#limits.set(name, Semaphore.makeUnsafe(concurrency));
    }
    const handlers = Object.fromEntries(Object.keys(specs).map((name) => [name, (call: DurableCall<unknown>) => this.#attempt(name, call)]));
    this.#durability = new Durability({
      context: ctx,
      channel: "durable-machines",
      handlers,
      methods: Object.fromEntries(
        Object.entries(specs).map(([name, { timeoutMs, retries = 1 }]) => [
          name,
          { ...(timeoutMs === undefined ? {} : { attemptTimeoutMs: timeoutMs }), retries: { maxAttempts: retries + INTERRUPTED_ATTEMPTS } },
        ]),
      ),
    });
  }

  /** One actor per operation, for `logic.provide({ actors })`. */
  actors(): Record<string, AnyActorLogic> {
    return Object.fromEntries(Object.keys(this.#specs).map((name) => [name, createAsyncLogic({ run: ({ input, signal }) => this.#invoke(name, input, signal) })]));
  }

  #ids(name: string, input: unknown) {
    const spec = this.#specs[name]!;
    const idempotencyKey = spec.idempotencyKey?.(input, this.#objectId()) ?? `${name}:${this.#objectId()}`;
    const tried = (input as { try?: unknown } | null)?.try;
    const operationId = spec.operationId?.(input, idempotencyKey) ?? `${idempotencyKey}:${typeof tried === "number" ? tried : 0}`;
    return { idempotencyKey, operationId };
  }

  /** The durable handler: one attempt of `run`, inside the object's limit for it. */
  async #attempt(name: string, { payload, attempt, signal }: DurableCall<unknown>) {
    const spec = this.#specs[name]!;
    const { idempotencyKey, operationId } = this.#ids(name, payload);
    const run = Effect.suspend(() => {
      const result = spec.run({ input: payload, idempotencyKey, operationId, attempt, signal });
      return Effect.isEffect(result) ? result : Effect.tryPromise({ try: () => result, catch: (error) => error });
    });
    const limit = this.#limits.get(name);
    try {
      return await Effect.runPromise(limit ? Semaphore.withPermits(limit, 1)(run) : run, { signal });
    } catch (error) {
      // Out of `retries`: the failure is the machine's to handle now, not the scheduler's.
      if (attempt >= (spec.retries ?? 1)) throw new NonRetryableError(error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  /**
   * Register this try (a no-op when it is already registered, as after a restart), then wait
   * for its result. The operation keeps running in the scheduler if the object is evicted.
   */
  async #invoke(name: string, input: unknown, signal: AbortSignal) {
    const { operationId } = this.#ids(name, input);
    const operation = this.#durability[name] as DurableOperation<(call: DurableCall<unknown>) => unknown>;
    await operation({ id: operationId, payload: input });
    const result = await this.#settled(operation, operationId, signal);
    const kv = this.#ctx.storage.kv;
    if (result.status === "completed") {
      kv.put(LAST_PREFIX + name, result.result);
      return result.result;
    }
    if (result.status !== "failed") throw new Error(`${operationId}: ${result.status}`);
    const fallback = this.#specs[name]!.fallback;
    if (fallback) {
      const last = kv.get(LAST_PREFIX + name);
      console.warn(`DurableMachine: ${operationId} failed (${result.error.message}); using the ${last === undefined ? "default" : "last known"} value`);
      return last === undefined ? fallback.value : last;
    }
    throw Object.assign(new Error(result.error.message), { name: result.error.name });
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

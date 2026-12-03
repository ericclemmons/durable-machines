import { LifecycleCapability, type DurableObjectCapability, type LifecycleJobContext, type LifecycleJobOutcome } from "agents/lifecycle";
import {
  DurabilityScheduler,
  type DurabilityContext,
  type DurabilitySchedulerOptions,
  type DurableOperationResult,
} from "durability";
import { createAsyncLogic } from "xstate";

const ALARM_JOB = "durability-alarm";
/** How often a waiting invoke rereads its operation, in case it missed the settled event. */
const RESULT_POLL_MS = 5_000;

type PhysicalAlarm = Pick<DurableObjectStorage, "getAlarm" | "setAlarm" | "deleteAlarm">;

/**
 * Runs a `DurabilityScheduler` on a Lifecycle job instead of the Durable Object's
 * alarm. durability and Lifecycle each assume they own the one physical alarm,
 * and each overwrites or deletes the other's. Here Lifecycle stays the only
 * writer: durability's alarm becomes the `durability-alarm` job, so the
 * machine's wake, outbox and prune jobs keep working unchanged.
 *
 * ```ts
 * readonly #ops = new Durability({ scheduler: new LifecycleScheduler(this.machine, this.ctx).scheduler, handlers });
 * ```
 *
 * Don't define `alarm()` on the class, and don't attach durability to `this.ctx`
 * directly: that scheduler would write the physical alarm itself.
 */
export class LifecycleScheduler extends LifecycleCapability implements DurableObjectCapability {
  readonly scheduler: DurabilityScheduler;
  #ctx: DurableObjectState;
  /** Alarm runs in progress. While one runs, its job counts as gone, so the run's final reconcile arms the next. */
  #running = 0;

  constructor(machine: { use(capability: DurableObjectCapability): unknown }, ctx: DurableObjectState, options: DurabilitySchedulerOptions = {}) {
    super("durability");
    this.#ctx = ctx;
    machine.use(this);
    this.scheduler = new DurabilityScheduler({ ...options, context: this.#context() });
  }

  async onJob({ job }: LifecycleJobContext): Promise<LifecycleJobOutcome> {
    if (job.fn !== "alarm") return;
    this.#running++;
    const run = this.scheduler.alarm().finally(() => this.#running--);
    // An attempt can take seconds (a provider call): run it beside the queue, not in it, so wake and outbox jobs don't wait.
    this.lifecycle.trackAlarmWork(run);
    this.#ctx.waitUntil(run.catch((error: unknown) => console.error("durability: alarm run failed", error)));
  }

  /** The object's context, with the alarm methods backed by the `durability-alarm` job. */
  #context(): DurabilityContext {
    const { storage } = this.#ctx;
    const alarm: PhysicalAlarm = {
      getAlarm: async () => (this.#running ? null : (this.lifecycle.jobs.get(ALARM_JOB)?.time ?? null)),
      setAlarm: async (time) => this.#write(this.lifecycle.jobs.push({ id: ALARM_JOB, fn: "alarm", time: +time })),
      deleteAlarm: async () => this.#write(this.lifecycle.jobs.cancel(ALARM_JOB)),
    };
    const withAlarm = <T extends object>(target: T): T =>
      new Proxy(target, {
        get(object, key) {
          if (key in alarm) return alarm[key as keyof PhysicalAlarm];
          if (key === "transaction") {
            return (closure: (txn: DurableObjectTransaction) => Promise<unknown>) =>
              storage.transaction((txn) => closure(withAlarm(txn)));
          }
          const value: unknown = Reflect.get(object, key, object);
          return typeof value === "function" ? value.bind(object) : value;
        },
      });
    // `id` isn't in durability's context type, but its scheduler reads it for retry reports.
    return { storage: withAlarm(storage), waitUntil: (promise) => this.#ctx.waitUntil(promise), id: this.#ctx.id } as DurabilityContext;
  }

  /**
   * The job row is written synchronously, inside durability's transaction.
   * Lifecycle's re-arm of the physical alarm finishes later; don't hold the transaction for it.
   */
  #write(rearm: Promise<unknown>) {
    rearm.catch((error: unknown) => console.error("durability: Lifecycle re-arm failed", error));
  }
}

/** One operation of a `Durability` instance: `ops.charge`. */
type Operation<TInput, TOutput> = ((input: { id: string; payload: TInput }) => Promise<void>) & {
  getResult(id: string): Promise<DurableOperationResult<TOutput>>;
};

type Source<TInput, TOutput> = {
  /** Its `afterCommit()` holds the call until the state that invoked it is stored. */
  machine: { afterCommit(): Promise<void> };
  /** The `Durability` instance that owns `op`. */
  ops: { lifecycle(hook: (event: object) => void): () => void };
  op: Operation<TInput, TOutput>;
};

/**
 * An invoked actor whose work is a durability operation with a stable key.
 * The machine still sees `onDone` and `onError`; durability keeps the call, its
 * attempts and its result in SQLite. After a restart, the restored invoke
 * registers the same key again, which does nothing, and waits for that call.
 *
 * ```ts
 * chargeCard: durableInvoke(() => ({ machine: this.machine, ops: this.#ops, op: this.#ops.charge }), (input) => `charge:${input.orderId}`),
 * ```
 *
 * - The call is registered only after the state that invoked it is stored, so a turn that rolls back calls nothing.
 * - Same key with a different input throws: the input must be deterministic for its key.
 * - Stopping the invoke stops waiting; the operation still finishes. Handlers must be idempotent by `id`.
 */
export function durableInvoke<TInput, TOutput>(source: () => Source<TInput, TOutput>, key: (input: TInput) => string) {
  return createAsyncLogic<TOutput, TInput>({
    run: async ({ input, signal }) => {
      const { machine, ops, op } = source();
      await machine.afterCommit();
      const id = key(input);
      await op({ id, payload: input });
      return awaitResult(ops, op, id, signal);
    },
  });
}

async function awaitResult<TOutput>(
  ops: Source<unknown, TOutput>["ops"],
  op: Pick<Operation<never, TOutput>, "getResult">,
  id: string,
  signal: AbortSignal,
): Promise<TOutput> {
  for (;;) {
    signal.throwIfAborted();
    let wake = () => {};
    const woken = new Promise<void>((resolve) => (wake = resolve));
    // Subscribe before reading, so a settlement between the two isn't missed.
    const off = ops.lifecycle((event) => "id" in event && event.id === id && wake());
    const timer = setTimeout(wake, RESULT_POLL_MS);
    signal.addEventListener("abort", wake, { once: true });
    try {
      const result = await op.getResult(id);
      if (result.status === "completed") return result.result;
      if (result.status === "failed") throw Object.assign(new Error(result.error.message), { name: result.error.name });
      if (result.status === "not_found") throw new Error(`Durable operation "${id}" was purged`);
      await woken;
    } finally {
      off();
      clearTimeout(timer);
      signal.removeEventListener("abort", wake);
    }
  }
}

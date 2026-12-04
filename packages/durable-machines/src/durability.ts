import type { DurableOperationResult } from "durability";

/** How often a waiting invoke rereads its operation, in case it missed the settled event. */
const RESULT_POLL_MS = 5_000;

/**
 * A `Durability` instance whose handlers run invoked actors: an actor whose `src`
 * names one of its handlers runs as that durable operation.
 */
export type DurableOperations = { lifecycle(hook: (event: object) => unknown): () => void };

/** One operation of a `Durability` instance: `ops.chargeCard`. */
export type Operation = ((input: { id: string; payload: unknown }) => Promise<void>) & {
  getResult(id: string): Promise<DurableOperationResult<unknown>>;
};

/** The handler of `ops` named `src`, if there is one. */
export function operationOf(ops: DurableOperations | undefined, src: unknown): Operation | undefined {
  if (!ops || typeof src !== "string" || src === "lifecycle") return undefined;
  const op = (ops as unknown as Record<string, unknown>)[src];
  return typeof op === "function" && "getResult" in op ? (op as Operation) : undefined;
}

/**
 * The operation's idempotency key: its source and its input, keys sorted. A restored
 * invoke has the same input, so it gets the same key and reattaches to the same call.
 */
export function operationKey(src: string, input: unknown): string {
  return `${src}:${JSON.stringify(input ?? null, (_key, value: unknown) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : value,
  )}`;
}

/** Wait for the operation's result, while `waiting()` says the invoke still wants it. */
export async function awaitResult(ops: DurableOperations, op: Operation, id: string, waiting: () => boolean): Promise<unknown> {
  for (;;) {
    let wake = () => {};
    const woken = new Promise<void>((resolve) => (wake = resolve));
    // Subscribe before reading, so a settlement between the two isn't missed.
    const off = ops.lifecycle((event) => "id" in event && event.id === id && wake());
    const timer = setTimeout(wake, RESULT_POLL_MS);
    try {
      const result = await op.getResult(id);
      if (result.status === "completed") return result.result;
      if (result.status === "failed") throw Object.assign(new Error(result.error.message), { name: result.error.name });
      if (result.status === "not_found") throw new Error(`Durable operation "${id}" was purged`);
      await woken;
    } finally {
      off();
      clearTimeout(timer);
    }
    // The invoke stopped (its state exited, or the object rebooted): the operation still finishes.
    if (!waiting()) return undefined;
  }
}

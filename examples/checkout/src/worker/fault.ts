import { Schema } from "effect";

/** The two Durable Object errors callers handle differently: back off, or retry soon. */
export const FaultMode = Schema.Literals(["overloaded", "retryable"]);
export type FaultMode = typeof FaultMode.Type;

/** Thrown like the runtime's own errors: an Error with `.overloaded` or `.retryable` set. */
export class FaultError extends Error {
  readonly overloaded?: true;
  readonly retryable?: true;

  constructor(mode: FaultMode) {
    super(mode === "overloaded" ? "Durable Object is overloaded. Too many requests queued." : "Network connection lost.");
    this.name = "FaultError";
    if (mode === "overloaded") this.overloaded = true;
    else this.retryable = true;
  }
}

/** A fault a visitor turned on for a while. In memory: it ends when the time is up or the object restarts. */
export class Fault {
  #mode: FaultMode | undefined;
  #until = 0;

  set(mode: FaultMode | null, seconds: number) {
    this.#mode = mode ?? undefined;
    this.#until = mode ? Date.now() + seconds * 1000 : 0;
  }

  get active(): { mode: FaultMode; until: number } | null {
    return this.#mode && Date.now() < this.#until ? { mode: this.#mode, until: this.#until } : null;
  }

  check() {
    const active = this.active;
    if (active) throw new FaultError(active.mode);
  }
}

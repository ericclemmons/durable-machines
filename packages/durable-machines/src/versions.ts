import type { AnyStateMachine, AnyStateNode } from "xstate";

/**
 * What a deployed machine looks like to the objects it saved: its `version` and every state an
 * object can rest in. Final states aren't listed: an object there has nothing left to restore into.
 * Commit it next to the machines, as `machines.lock.json`.
 */
export type StateLock = Record<string, { version?: string; states: string[] }>;

/** Every non-final state of `machine`, by path (`payment`, `shipping.packing`). */
export function restingStates(machine: AnyStateMachine): string[] {
  const states: string[] = [];
  const visit = (node: AnyStateNode) => {
    for (const child of Object.values(node.states) as AnyStateNode[]) {
      if (child.type !== "final") states.push(child.path.join("."));
      visit(child);
    }
  };
  visit(machine.root);
  return states.sort();
}

/** The lock for `machines` as they are now. */
export function lockOf(machines: readonly AnyStateMachine[]): StateLock {
  return Object.fromEntries(
    machines.map((machine) => [machine.id, { ...(machine.version === undefined ? {} : { version: machine.version }), states: restingStates(machine) }]),
  );
}

/**
 * Compare `machines` with the lock from the last deploy. A saved object resting in a state the
 * machine no longer has can't be restored, so removing or renaming a non-final state needs a new
 * `version` and a `migrate` that moves those objects. Returns one line per problem; empty is fine.
 */
export function checkStates(machines: readonly AnyStateMachine[], lock: StateLock): string[] {
  const problems: string[] = [];
  const current = lockOf(machines);
  for (const machine of machines) {
    const locked = lock[machine.id];
    const now = current[machine.id]!;
    if (!locked) {
      problems.push(`${machine.id}: not in the lock yet. Write the lock to start checking it.`);
      continue;
    }
    const removed = locked.states.filter((state) => !now.states.includes(state));
    const before = problems.length;
    if (locked.version !== now.version && typeof machine.config.migrate !== "function") {
      problems.push(`${machine.id}: version ${locked.version ?? "(none)"} → ${now.version ?? "(none)"} with no \`migrate\`. Saved objects won't restore.`);
    } else if (removed.length && locked.version === now.version) {
      problems.push(
        `${machine.id}: ${removed.map((s) => `"${s}"`).join(", ")} removed, but the version is still ${now.version ?? "(none)"}. ` +
          "Objects resting there can't restore: set a new `version` and a `migrate` that moves them.",
      );
    }
    if (problems.length === before && JSON.stringify(locked) !== JSON.stringify(now)) {
      problems.push(`${machine.id}: the lock is out of date. Write it again.`);
    }
  }
  return problems;
}

import type { AnyStateMachine, AnyStateNode } from "xstate";

/**
 * Every state saved objects may rest in, per machine and per `version` that was ever deployed.
 * Append-only: a deploy adds its version (or states to it) and never removes one, because objects
 * saved by an old version can still be out there. Commit it next to the machines, as
 * `machines.lock.json`.
 */
export type StateLock = Record<string, { versions: Record<string, string[]> }>;

/**
 * A machine to check. Pass `deleteWhenDone: true` when its object uses that option: then its
 * root final states aren't listed, since those objects are deleted rather than kept. Until they
 * are (30 days by default), they still restore, so keep such a state around that long anyway.
 */
export type CheckedMachine = AnyStateMachine | { machine: AnyStateMachine; deleteWhenDone?: boolean };

const NO_VERSION = "(none)";

const unwrap = (checked: CheckedMachine) => ("machine" in checked ? checked : { machine: checked, deleteWhenDone: false });

/**
 * The states of `machine` a saved object can be in, by path (`payment`, `shipping.packing`).
 * Nested final states are listed: the parent is still running. Root final states are listed too,
 * unless `deleteWhenDone`.
 */
export function restingStates(machine: AnyStateMachine, { deleteWhenDone = false } = {}): string[] {
  const states: string[] = [];
  const visit = (node: AnyStateNode, depth: number) => {
    for (const child of Object.values(node.states) as AnyStateNode[]) {
      if (!(deleteWhenDone && depth === 0 && child.type === "final")) states.push(child.path.join("."));
      visit(child, depth + 1);
    }
  };
  visit(machine.root, 0);
  return states.sort();
}

const versionOf = (machine: AnyStateMachine) => machine.version ?? NO_VERSION;

/**
 * `lock` with `machines` as they are now added: each machine's current version gets its states
 * (merged with what it had). Nothing is removed.
 */
export function lockOf(machines: readonly CheckedMachine[], lock: StateLock = {}): StateLock {
  const next: StateLock = structuredClone(lock);
  for (const { machine, deleteWhenDone } of machines.map(unwrap)) {
    const entry = (next[machine.id] ??= { versions: {} });
    const recorded = entry.versions[versionOf(machine)] ?? [];
    entry.versions[versionOf(machine)] = [...new Set([...recorded, ...restingStates(machine, { deleteWhenDone })])].sort();
  }
  return next;
}

/**
 * Compare `machines` with the lock. For every recorded version:
 * - the current version must still have each state recorded for it: an object resting in a
 *   removed state can't restore. Removing one needs a new `version`.
 * - any other version needs the machine's `migrate`, which moves its objects to the current one.
 * Returns one line per problem; empty is fine.
 */
export function checkStates(machines: readonly CheckedMachine[], lock: StateLock): string[] {
  const problems: string[] = [];
  const checked = machines.map(unwrap);
  for (const id of Object.keys(lock)) {
    if (!checked.some(({ machine }) => machine.id === id)) problems.push(`${id}: in the lock but not checked. Saved ${id} objects may still exist; add the machine to the check.`);
  }
  for (const { machine, deleteWhenDone } of checked) {
    const entry = lock[machine.id];
    const version = versionOf(machine);
    if (!entry) {
      problems.push(`${machine.id}: not in the lock yet. Write the lock to start checking it.`);
      continue;
    }
    const now = restingStates(machine, { deleteWhenDone });
    for (const [recorded, states] of Object.entries(entry.versions)) {
      if (recorded === version) {
        const removed = states.filter((state) => !now.includes(state));
        if (removed.length) {
          problems.push(
            `${machine.id}: ${removed.map((s) => `"${s}"`).join(", ")} removed, but the version is still ${version}. ` +
              "Objects resting there can't restore: set a new `version` and a `migrate` that moves them.",
          );
        }
      } else if (typeof machine.config.migrate !== "function") {
        problems.push(`${machine.id}: objects saved by version ${recorded} need a \`migrate\` to restore into version ${version}.`);
      }
    }
    const recorded = entry.versions[version];
    if (!recorded || now.some((state) => !recorded.includes(state))) problems.push(`${machine.id}: the lock doesn't have version ${version} as it is now. Write it again.`);
  }
  return problems;
}

/** What `next` dropped from `base`: a lock may only grow. */
export function droppedFrom(base: StateLock, next: StateLock): string[] {
  const problems: string[] = [];
  for (const [id, { versions }] of Object.entries(base)) {
    for (const [version, states] of Object.entries(versions)) {
      const kept = next[id]?.versions[version];
      if (!kept) problems.push(`${id}: the lock dropped version ${version}. Saved objects from it may still exist.`);
      else {
        const gone = states.filter((state) => !kept.includes(state));
        if (gone.length) problems.push(`${id}: the lock dropped ${gone.map((s) => `"${s}"`).join(", ")} from version ${version}.`);
      }
    }
  }
  return problems;
}

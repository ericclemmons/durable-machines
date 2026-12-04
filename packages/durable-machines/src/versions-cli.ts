import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { checkStates, droppedFrom, lockOf, type CheckedMachine, type StateLock } from "./versions.ts";

export type VersionsCheckOptions = {
  machines: readonly CheckedMachine[];
  /** The committed lock, such as `new URL("../machines.lock.json", import.meta.url)`. */
  lockFile: URL | string;
  /** Add the machines as they are now to the lock instead of checking. */
  write?: boolean;
  /** The branch whose lock is what's deployed. Defaults to `origin/main`. */
  base?: string;
};

const git = (dir: string, ...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });

/**
 * The lock on `base`, or undefined when `base` doesn't have the file yet (it is new in this
 * change). A missing `base` is an error, not a pass: in CI that means a shallow checkout, and
 * checking against the change's own lock would let it hide a removed state.
 */
function baseLock(file: string, base: string): StateLock | undefined {
  const dir = dirname(file);
  try {
    git(dir, "rev-parse", "--verify", "--quiet", `${base}^{commit}`);
  } catch {
    throw new Error(`${base} isn't available, so the lock can't be checked against what's deployed. Fetch it first (git fetch origin main).`);
  }
  const path = `${git(dir, "rev-parse", "--show-prefix").trim()}${basename(file)}`;
  try {
    git(dir, "cat-file", "-e", `${base}:${path}`);
  } catch {
    return undefined;
  }
  return JSON.parse(git(dir, "show", `${base}:${path}`)) as StateLock;
}

/**
 * `pnpm check:versions`: fail when a deploy would strand saved objects. It checks the machines
 * against the lock in the working tree and against the one on `base` (what's deployed), so
 * editing the lock can't hide a removed state, and fails if the lock lost anything `base` has.
 * With `write`, it adds the machines as they are now; it never drops a version or a state.
 * Returns the exit code.
 */
export function runVersionsCheck({ machines, lockFile, write = false, base = "origin/main" }: VersionsCheckOptions): number {
  const file = typeof lockFile === "string" ? lockFile : fileURLToPath(lockFile);
  const working: StateLock = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as StateLock) : {};
  const deployed = baseLock(file, base);
  console.log(deployed ? `Checking against ${basename(file)} on ${base} too.` : `${basename(file)} is new: ${base} doesn't have it yet.`);
  if (write) {
    // Everything `base` and the working lock have, then the machines as they are now.
    const merged: StateLock = structuredClone(working);
    for (const [id, { versions }] of Object.entries(deployed ?? {})) {
      const entry = (merged[id] ??= { versions: {} });
      for (const [version, states] of Object.entries(versions)) {
        entry.versions[version] = [...new Set([...(entry.versions[version] ?? []), ...states])].sort();
      }
    }
    const next = lockOf(machines, merged);
    writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`);
    console.log(`✓ wrote ${basename(file)}`);
    return 0;
  }
  const problems = [
    ...checkStates(machines, working),
    ...(deployed ? droppedFrom(deployed, working) : []),
    // Against what's deployed, only the problems that strand objects count: new states are fine.
    ...(deployed ? checkStates(machines, deployed).filter((p) => !p.includes("Write it again") && !p.includes("not in the lock yet")) : []),
  ];
  const unique = [...new Set(problems)];
  for (const problem of unique) console.error(`✗ ${problem}`);
  if (unique.length) {
    console.error("Run `pnpm check:versions --write` once the change is safe for saved objects.");
    return 1;
  }
  const ids = machines.map((m) => ("machine" in m ? m.machine : m).id).join(", ");
  console.log(`✓ ${ids}: every saved state still restores${deployed ? ` (checked against ${base} too)` : ""}`);
  return 0;
}

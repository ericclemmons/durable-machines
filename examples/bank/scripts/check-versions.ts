// Fails when a machine drops a state saved objects may rest in, without a new version and `migrate`.
// `--write` records the machines as they are now; commit machines.lock.json with the deploy.
import { readFileSync, writeFileSync } from "node:fs";
import { checkStates, lockOf, type StateLock } from "durable-machines/versions";
import { accountMachine } from "../src/machines/account";
import { bankMachine } from "../src/machines/bank";
import { transferMachine } from "../src/machines/transfer";

const machines = [accountMachine, transferMachine, bankMachine];
const file = new URL("../machines.lock.json", import.meta.url);

if (process.argv.includes("--write")) {
  writeFileSync(file, `${JSON.stringify(lockOf(machines), null, 2)}\n`);
  console.log("✓ wrote machines.lock.json");
} else {
  const lock = JSON.parse(readFileSync(file, "utf8")) as StateLock;
  const problems = checkStates(machines, lock);
  for (const problem of problems) console.error(`✗ ${problem}`);
  if (problems.length) {
    console.error("Run `pnpm check:versions --write` once the change is safe for saved objects.");
    process.exit(1);
  }
  console.log(`✓ ${machines.map((m) => m.id).join(", ")}: every saved state still restores`);
}

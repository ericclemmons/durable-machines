// Fails when a deploy would strand saved objects: a state they may rest in is gone without a new
// `version` and `migrate`. Checked against the lock here and on origin/main (what's deployed).
// `--write` adds the machines as they are now; commit machines.lock.json with the change.
import { runVersionsCheck } from "durable-machines/versions/cli";
import { accountMachine } from "../src/machines/account";
import { bankMachine } from "../src/machines/bank";
import { transferMachine } from "../src/machines/transfer";

process.exitCode = runVersionsCheck({
  // `deleteWhenDone` objects aren't kept in their final states (see objects.ts).
  machines: [accountMachine, { machine: transferMachine, deleteWhenDone: true }, bankMachine],
  lockFile: new URL("../machines.lock.json", import.meta.url),
  write: process.argv.includes("--write"),
});

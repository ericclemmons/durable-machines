# Changelog

## 0.5.1

- `durable-machines/protocol` exports Effect schemas for `AnyEvent`, `JsonPatch`, `JournalEntry`, `ActorView`, `ObjectState`, `OutboxItem`, `MachineView`, `MachineCommit` and `MachineReset`, so clients can decode views, frames and `history` / `at` results instead of casting them. The types of the same names are derived from them; arrays stay mutable, and other fields are now `readonly` except on `JournalEntry`.
- The inspector decodes the view, `xstate.commit` and `xstate.reset` frames, and `at` and `history` answers. It skips a frame that doesn't match and logs a warning. An object without `at` or `history` still falls back quietly; any other error is logged.

## 0.5.0

- `operations`: an invoked actor can run as a `durability` operation, with its result read back after eviction. `idempotencyKey(input, objectId, { epoch })` is required: what the service sees, the same on every try. `epoch` changes on every `reset()`. Each try is its own operation (`<idempotencyKey>:<input.try>`), so the machine owns retries. Earlier tries' settled rows are deleted when a new try starts. `timeoutMs` doesn't count time in `hold` (the debugger clock; the timeout resumes with the time left); timeouts count against `retries` (default 1) and fail with `OperationTimeout`. Optional `retryable` (typed with `run`'s error), `concurrency` (an Effect semaphore, taken before the timeout starts) and `fallback: { value, when? }` (reads only; last result per idempotency key). `run` may return an Effect. `reset()` purges operations and last-known values and starts a new epoch.
- The checkout's `chargeCard` and `refundCharge` are operations. Only `CardDeclined` declines. Any other error leaves the outcome unknown, so the Payment asks again with the same key, backing off from 2 s to 5 minutes. After 8 tries it waits in `unconfirmed` and tells the Order (`payment.pending`, Order state `unconfirmed`), whose `CHECK_AGAIN` has it ask once more. The pretend provider honours idempotency keys.

## 0.4.0

- `deleteWhenDone` (`true` for 30 days, or `{ afterMs }`): once the root machine has been in a final state that long, an `expire` alarm runs `deleteAlarm()` and `deleteAll()` (any compatibility date) and leaves a tombstone key; when the object starts again, `durability` may recreate its empty tables. The object then rejects every message, so senders get `outbox.failed`, and runs no alarms; `reset()` starts it again. It waits while outbox messages are still going out. Off by default.
- Objects that were already done when `deleteWhenDone` is turned on record when they finished on their next start, and count 30 days from then.
- `durable-machines/versions`: `machines.lock.json` keeps, per machine, every deployed `version` and the states its objects may rest in (final ones too, except root final states with `deleteWhenDone`). `checkStates` fails when a state is gone without a new version, or an old version has no `migrate`; `droppedFrom` fails when the lock lost anything. `durable-machines/versions/cli` (`runVersionsCheck`) also checks against the lock on `origin/main`, and `--write` only appends. The examples run it in `pnpm check`.

## 0.3.0

- `durability` owns the object's alarm. Timers, outbox deliveries and the daily journal trim run as `durability` named alarms (`wake`, `deliver`, `prune`) instead of agents Lifecycle jobs. Lifecycle still starts the object and serves its WebSockets.
- The outbox is its own `xstate_outbox` table, written in the same transaction as the checkpoint. Delivery rules are unchanged: 5 attempts with backoff, a separate backoff for overloaded receivers, `outbox.failed` when a message is given up.
- On first start, outbox messages an older version left as Lifecycle jobs move to `xstate_outbox` with the same id and due time, and are delivered from there. The old wake and prune jobs are dropped; they are set again from the checkpoint.
- The host class must not define `alarm()`: the constructor throws if it does.
- `use()` throws for a capability with `onJob`: Lifecycle jobs can't run without Lifecycle's alarm. On start, the object warns about other capabilities' rows left in `cf_agents_jobs`.
- Overlapping `deliver` runs skip rows already in flight, and each outcome re-reads the row, so a message is never both delivered and given up. A run sets the next alarm only for rows not in flight; the run sending a row sets it when that ends. A message whose outcome the machine keeps failing to handle is dropped after 5 tries. One run takes at most 50 due rows.
- **No downgrade to 0.2.** Once an object starts on 0.3, its waiting messages are in `xstate_outbox` and its alarm belongs to `durability`. 0.2 reads neither: those messages would never be sent, and its timers would wait for an alarm that never comes.

## 0.2.0

- The journal is a [`durability`](https://github.com/avenceslau/durability) `DurabilityLog` in new `durability_log_*` tables. Each entry carries the JSON Patch that undoes it, and `machine.history.at(seq)` (the `at` callable for clients) rebuilds the object as of any entry.
- Journal entries are kept 30 days by default (`journal: { maxAgeMs }`). `r2JournalStorage` moves trimmed entries to R2 instead.
- Objects move their old `xstate_journal` table into the log on first start, then drop it.
- `history` is now an instance property: a function with `.at(seq)`.
- Entries and envelopes carry `traceId` and `messageId`, so one trace can be followed across objects.
- One structured log line per journal entry for Workers Logs. Turn them off with `wideEvents: false`.
- `durability` (`^5.6.1`) is a dependency. Apps that use it too must resolve one copy.

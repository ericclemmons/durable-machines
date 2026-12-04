# Changelog

## 0.4.0

- `deleteWhenDone` (`true` for 30 days, or `{ afterMs }`): once the root machine has been in a final state that long, an `expire` alarm deletes the object's storage with `storage.deleteAll()`, so it stops existing. Off by default.
- `durable-machines/versions`: `lockOf(machines)` records every non-final state per machine `version`; `checkStates(machines, lock)` fails when a state saved objects may rest in is gone without a new `version` and a `migrate`. The examples run it in `pnpm check`.

## 0.3.0

- `durability` owns the object's alarm. Timers, outbox deliveries and the daily journal trim run as `durability` named alarms (`wake`, `deliver`, `prune`) instead of agents Lifecycle jobs. Lifecycle still starts the object and serves its WebSockets.
- The outbox is its own `xstate_outbox` table, written in the same transaction as the checkpoint. Delivery rules are unchanged: 5 attempts with backoff, a separate backoff for overloaded receivers, `outbox.failed` when a message is given up.
- On first start, outbox messages an older version left as Lifecycle jobs move to `xstate_outbox` with the same id and due time, and are delivered from there. The old wake and prune jobs are dropped; they are set again from the checkpoint.
- The host class must not define `alarm()`: the constructor throws if it does.

## 0.2.0

- The journal is a [`durability`](https://github.com/avenceslau/durability) `DurabilityLog` in new `durability_log_*` tables. Each entry carries the JSON Patch that undoes it, and `machine.history.at(seq)` (the `at` callable for clients) rebuilds the object as of any entry.
- Journal entries are kept 30 days by default (`journal: { maxAgeMs }`). `r2JournalStorage` moves trimmed entries to R2 instead.
- Objects move their old `xstate_journal` table into the log on first start, then drop it.
- `history` is now an instance property: a function with `.at(seq)`.
- Entries and envelopes carry `traceId` and `messageId`, so one trace can be followed across objects.
- One structured log line per journal entry for Workers Logs. Turn them off with `wideEvents: false`.
- `durability` (`^5.6.1`) is a dependency. Apps that use it too must resolve one copy.

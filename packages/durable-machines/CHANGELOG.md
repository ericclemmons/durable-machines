# Changelog

## 0.2.0

- The journal is a [`durability`](https://github.com/avenceslau/durability) `DurabilityLog` in new `durability_log_*` tables. Each entry carries the JSON Patch that undoes it, and `machine.history.at(seq)` (the `at` callable for clients) rebuilds the object as of any entry.
- Journal entries are kept 30 days by default (`journal: { maxAgeMs }`). `r2JournalStorage` moves trimmed entries to R2 instead.
- Objects move their old `xstate_journal` table into the log on first start, then drop it.
- `history` is now an instance property: a function with `.at(seq)`.
- Entries and envelopes carry `traceId` and `messageId`, so one trace can be followed across objects.
- One structured log line per journal entry for Workers Logs. Turn them off with `wideEvents: false`.
- `durability` (`^5.6.1`) is a dependency. Apps that use it too must resolve one copy.

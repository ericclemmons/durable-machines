# DurableMachine as the Durable Object host for `createDurable`

Prototype. `DurableMachine` drives XState's experimental `xstate/durable`
(`xstate@6.0.0-beta.8`) instead of `createActor` / `restoreActor`. The public API
from `main` (`new DurableMachine(host, logic, options)`) is unchanged except for the
`actor` getter (see [API](#api)).

```ts
export class Account extends DurableObject<Env> {
  readonly machine = new DurableMachine(this, accountMachine, {
    input: (accountId) => ({ accountId, balance: 100, frozen: false }),
    actions: { toTransfer: ({ transferId, event }) => this.machine.deliver("Transfer", transferId, event) },
    pace: 700,
  });
}
```

The constructor still provides `actions`, `actors`, `guards` and `delays` to
`logic.provide()`, reads bindings from `host.env`, installs
`Lifecycle.install(host).use(this).use(this.webSockets)`, and broadcasts commits to
`machine.webSockets`. `createDurable` runs on the provided logic. The object's `alarm()` is
`durability`'s scheduler (see [Alarms](#alarms)); Lifecycle runs no jobs.

## Loop

```
boot (onStart, reset, failed turn)
  restore(checkpoint) | initialTransition(input)  ->  executeEffects(effects)
per turn (send, wake alarm, dead letter, child reported up)
  transition(state, event) -> executeEffects(effects)
  drain the mailbox (events children sent to the root) the same way
  checkpoint(state) + journal + inbox ids + outbox rows + wake/deliver alarms  in one storage.transaction
  broadcast xstate.commit
```

`state` stays in memory while the object lives. `restore()` runs only on boot.
Turns run one at a time (`#exclusive`), because `executeEffects` calls must not overlap.
`createDurable` runs with `captureRootEvents: false`: every event a child sends to
the root goes to `enqueueRootEvent`, into one FIFO mailbox that the turn drains before
it commits. An event that arrives between turns (an invoked promise settles) starts a
turn of its own.

## Adapter mapping

| `createDurable` operation | Durable Object primitive |
| --- | --- |
| `executeAction` | Runs the action body in place. `deliver()` inside it only records the message. |
| `enqueueRootEvent` | In-memory mailbox, drained in the same turn. |
| `scheduleTimer` | `Map<"${address}:${JSON.stringify(timer)}", { address, timer, at }>`, saved with the checkpoint. A key already in the map keeps its deadline (restore must not extend it). |
| `cancelTimer` / `cancelAllTimers` | Delete from the map. |
| (wake) | The `wake` named alarm at the earliest `at`. When it runs, each due timer becomes `{ type: "xstate.timer", ...timer }`: `transition()` for the root, `deliverEvent(ref, ref, event)` for a child found with `getActorRef(state, address)`. A child that is gone is skipped. |
| `deadLetter` | Journaled as `rejected`; the reason and schema issues are returned by `send()`. The `unhandled` entry inspection reports for the same event is dropped. |
| `deliver()` (host API) | Recorded, then inserted into `xstate_outbox` in the turn's transaction, which also sets the `deliver` alarm for the earliest row. Journaled as `sent` right after the root transition whose action called it (`executeAction` marks the root's actions), ahead of child transitions its earlier effects caused. A successful delivery writes no entry; its commit frame still goes out so clients drop the outbox item. |
| `inspect` option | Same `JournalEntry` records and `ActorView`s as before. Actors are keyed by address. A timer firing is journaled as the event it delivers (`xstate.after`, `xstate.timeout.state`). |
| `startActor`, `stopActor`, `terminateActor`, `sendEvent`, `runLogic` | Not implemented: local behavior. Children are co-located and embedded in the checkpoint. |

## Creation, journal table

- `createdBy: { event, input(event, name) }` (instead of `input`): `#boot` finds no checkpoint
  and no saved input, so there is no execution state. `send()` of any other event returns
  "`Class/name` hasn't been created yet". The creating event (through `send()` or `create()`)
  runs `initialTransition(input)`; the input goes to `xstate:input` in the same transaction as
  the first checkpoint, and an `xstate.reset` frame goes to clients. The event itself is not
  sent to the machine; the journal shows `xstate.init` from the sender. A repeat is acknowledged
  as a duplicate. `reset()` deletes the input too, so the object waits to be created again.
- Every journal entry is appended to a `durability` `DurabilityLog` (channel
  `durable-machines.journal`) in the turn's `transactionSync`, with its `undo` JSON Patch (state
  after → state before), and the `xstate:journal` head (newest seq, log offset of seq 1, newest
  state) moves with it. `DurabilityLog.append` writes in its own nested `transactionSync` before
  its first `await`, so it joins the turn's. Entries recorded during a turn stay unsaved until
  then, so `sent` entries can be placed after their transition and renumbered, and seqs stay
  gapless (a seq's offset is `base + seq - 1`). The view keeps the last `journalSize`;
  `history({ before, limit })` pages through the log and `history.at(seq)` applies undo patches
  from the head down to `seq` (both also on `MachineCallables`, as `history` and `at`). Undo
  patches are per entry: `#onInspect` keeps a running state, and the turn's last entry also
  carries whatever the running state missed, measured against the checkpoint. The daily
  `prune` named alarm runs `log.trim()` (30 days by default; `journal.cold` flushes instead of
  deleting). A journal from an older version (the `xstate_journal`
  table, or inline in the checkpoint) moves into the log on boot, renumbered without gaps.
- Every row carries the turn's `traceId` (the envelope's, else the `traceId` option's, else a
  new UUID; timers keep the trace that set them, kicked turns continue the last one) and, for
  rows from the envelope's sender, its `messageId`. `deliver()` puts both in the envelope, and
  `sent` rows get `cause`, the seq of the transition that queued them. Each saved row is also
  `console.log`ged as a wide event (`wideEvent()`).
- An object loaded by ID without a name (Data Studio, the local explorer) aborts itself once that
  call ends, so the next call by name gets a named copy (workerd#8537). `classify()` treats
  that error and `.durableObjectReset` as retryable. `restartIfNameless()` is exported for
  objects that install Lifecycle themselves, such as a debugger clock.

## Atomicity

Adapter operations return synchronously, which `createDurable` treats as accepted.
Nothing reaches storage until the turn's effects and mailbox settle. Then a single
`storage.transaction` writes the checkpoint, journal rows, inbox ids, timer map and outbox
rows, and sets the `wake` and `deliver` alarms (durability writes alarm rows and reconciles
the physical alarm inside the same transaction). A snapshot and the messages it produced
commit together or not at all.

## Alarms

`durability` owns the object's physical alarm. `DurableMachine` defines `host.alarm` (and
throws if the class already has one), so Lifecycle never installs its own alarm handler and,
pushing no jobs, never calls `setAlarm`. Three named alarms on the `durable-machines` channel
of a `DurabilityAlarms` do the work:

| Alarm | Runs | Replaces |
| --- | --- | --- |
| `wake` | Due timers, and the 10 s resume while an invoked promise or callback runs | Lifecycle job `xstate-wake` |
| `deliver` | Every due `xstate_outbox` row, then sets itself for the next one not in flight (the run sending a row sets the alarm when it finishes) | Lifecycle jobs `fn: "deliver"` |
| `prune` | `log.trim()`, daily (`every(DAY_MS)`, kept scheduled with `raiseActivity`) | Lifecycle job `xstate-prune-journal` |
| `expire` | With `deleteWhenDone`: once the root has been done long enough (from `xstate:done-at`) and the outbox is empty (else again in 10 min), `deleteAlarm()`, `deleteAll()`, a `xstate:deleted` tombstone, `sync()`, then `ctx.abort(reason, { retryAlarm: false })` before the scheduler writes again. A tombstoned object skips `onStart`, rejects sends and runs no alarms until `reset()` | (new) |

Delivery keeps its rules: a fresh stub per attempt, 5 attempts with exponential backoff
(250 ms base, 10 s cap, jittered), an overloaded receiver backs off separately (1 s base,
60 s cap, 8 times), a rejection or unknown binding dead-letters at once, and a dead letter
deletes the row in the transaction of its `outbox.failed` turn. A row is deleted after a
successful delivery; an object that stops before that sends it again, and the receiver drops
the duplicate by message id. The clock parks a row by setting `due` a year out and releases
it by setting `due` to now.

Migration: on start, `xstate`'s rows in Lifecycle's `cf_agents_jobs` table are re-enqueued.
`deliver` jobs become `xstate_outbox` rows with the same id, payload and due time; `wake` and
`prune-journal` jobs are dropped, because the checkpoint's timers and `raiseActivity` set
their alarms again. The rows are read and deleted with SQL: Lifecycle's `jobs.cancel()` would
re-arm the alarm from an empty queue, which deletes the one durability set.

If a turn throws (an action throws, `executeEffects` rejects, the transaction fails),
recorded intents are discarded and the object reboots from the last committed
checkpoint. The previous execution's live children are stopped and its adapter is
fenced off by a generation counter, so a late completion cannot leak into the new one.

## Call diff

Baseline: `923bdaa` (`main` after [PR #1](https://github.com/ericclemmons/durable-machines/pull/1)). Implemented in [PR #2](https://github.com/ericclemmons/durable-machines/pull/2), not merged.

```diff
 new DurableMachine(host, logic, options)
   #logic = logic.provide({ actions, actors, guards, delays }); #env = host.env
   Lifecycle.install(host).use(this).use(this.webSockets)
 DurableObject.send(event, envelope) -> DurableMachine.send(event, envelope)
   await start(); await lifecycle.ready()
-  storage.transactionSync(() => actor.send(event); #persist())   // createActor, sync
+  #exclusive(() => #transact(() => #step(event)))
+    #step: durable.transition(state, event) -> await durable.executeEffects(effects)
+      executeAction -> action.exec(runtime) -> deliver() -> #outgoing.push(intent)
+      scheduleTimer/cancelTimer -> #timers map
+      enqueueRootEvent -> #mailbox.push
+      deadLetter -> #onRejected -> journal "rejected", #rejection
+    #settle: #step(mailbox.shift()) until empty
+    #save: transactionSync(kv.put(checkpoint, timers, journal, inbox) + jobs.push(outbox) + jobs.push(xstate-wake))
+    on throw: #boot() from storage, rethrow
   #commit() -> #broadcast(xstate.commit) -> webSockets.getConnections()[].send
 view() -> await start() -> #view()
 onStart
-  #boot: restoreActor(logic, snapshot).start() | createActor(logic, { input }).start()
+  #boot: createDurable(logic, #adapter(live), { captureRootEvents: false, inspect })
+         restore(checkpoint) | initialTransition(input) -> executeEffects(effects)
 onJob("wake")
-  #persist() -> nextTimerDeadline(snapshot) -> jobs.push(xstate-wake)   // timers ran on setTimeout
+  #fireTimers: due timers -> #step(xstate.timer) | deliverEvent(childRef, childRef, xstate.timer)
 onJob("deliver") / onJobError -> #deadLetter
-  transactionSync(actor.send(outbox.failed))
+  #exclusive(() => #transact(() => #step(outbox.failed)))
```

## Verified

- With `createdBy` and the journal table, `cf dev` in `examples/bank`: each Transfer starts with
  `xstate.init` from `Account/127.0.0.1`; every `sent` entry follows the transition that queued it;
  `/api/view/transfer/nope` fails with "hasn't been created yet"; `xstate_journal` holds every
  entry. The CI example (since removed): a push to `acme/web` journals `sent build.requested` right after the
  Project's `scm.event`, before the spawned build's `xstate.init`.

- After rebasing on `main`: `pnpm check`, `pnpm --filter durable-machines build`, and
  `cf build` in `examples/bank` and the CI example (since removed): pass.
- `examples/bank` with `cf dev`: reset, deposit $60, send $10 to alice and $150 to bob.
  The $10 transfer completed. The $150 one waited in `review` and left on `xstate.after`
  12.01 s later, then bob (frozen) bounced it and it was refunded. Balance 150 (100 + 60 − 10),
  no holds, no dead letters. The `/bank/` page loads with no errors.
- The CI example (since removed) with `cf dev`: a push to `acme/web` ends with `build.settled` on
  `Project/free-web` and a delivered `build.finished`.
- Earlier, on the old API, with `vite dev` end to end: push → Installation → Account → Project → BuildWorkflow →
  build child → `build.settled` → `build.finished` back to the Account. Fan-out to two
  accounts. Outbox `delivered` and `retrying` (chaos `retryable`) entries.
- Root `after` timer through the wake job (TTL set to 4 s for the test, then reverted):
  `fresh → refreshing → fresh`, re-armed each time.
- Child `timeout` through the wake job (5 min set to 3 s, then reverted):
  `running.installing → failed` on `xstate.timeout.state`, then `build.settled` to the parent.
- Restore after local eviction in the middle of a build: the object restored with
  the child in `running.cloning` and kept going.
- WebSocket: `MachineView` on connect, `xstate.commit` frames after, RPC `send`
  returns `invalidEvent: buildId: Missing key` for a bad client event.
- [`experiments/rejection-probe.ts`](experiments/rejection-probe.ts): a schema-invalid event returns the same
  snapshot plus one `@xstate.deadLetter` effect; the adapter gets the issues.
- [`experiments/local-probe.ts`](experiments/local-probe.ts): restoring a checkpoint with a pending child timer
  calls `scheduleTimer` with the remaining delay; an in-flight async child restarts.

Not verified end to end: `outbox.failed` after retries run out, and the debugger clock
while paused (code paths unchanged).

## Remote children (another Durable Object)

[`experiments/remote-probe.ts`](experiments/remote-probe.ts), two fake hosts. Result: **partly**.

Works:

- `startActor(actor)` that does not call `actor.start()` keeps a spawned child inert on
  host A. `actor.address` (`parent/w1`), `src` and input are available to ship it.
- With an adapter `sendEvent`, `enq.sendTo("w1")` reaches `sendEvent(parent, parent/w1, event)`.
- `checkpoint(state, { embedChildren: false })` writes `children.w1 = { address, remote: true, src }`
  and the context ref as `{ "@actor": "parent/w1" }`.
- `restore()` of that checkpoint starts nothing, `getActorRef(state, "parent/w1")` returns a
  handle (`getSnapshot()` is `{ status: "active" }` only), the context ref resolves to the
  same handle, and sends to it go through `sendEvent`.
- `enq.sendTo({ "@actor": "elsewhere/thing" })` with an adapter `sendEvent` reaches
  `sendEvent` with the serialized ref itself as `target` (no `.address`), so a host can
  route any address. Without `sendEvent` it is a `missingTarget` dead letter.
- Child → parent: on host B the child is a root, so `enq.sendTo(parent)` is a
  `missingTarget` dead letter. Passing `replyTo: { "@actor": "parent" }` in the input
  works: B's `sendEvent` gets the serialized ref and the host forwards it.
- Completion: a host-built `{ type: "xstate.done.actor", actorId: "w1", output }` (no
  `sessionId`) passed to A's `transition()` is accepted and removes the child.

Missing:

- `terminateActor(handle, termination)` throws (`actor._terminate is not a function`).
  There is no supported way to complete a remote handle; the docs say not to build
  completion events by hand, but that is the only path that works.
- Host B cannot root an execution at `parent/w1`; its root address is the machine id
  (`worker`). The host has to map addresses both ways.
- `embedChildren` applies to the whole tree, so one checkpoint cannot embed local children
  (the Project's builds) and reference remote ones. The default embedded checkpoint of
  a child started elsewhere embeds a stale local copy.
- Until the first restore, the child on host A is a real unstarted actor, not a handle:
  its `getSnapshot()` is its initial state.
- `incarnation` tokens have no API; a host would edit persisted JSON to stamp them.
- Not tried: `stopActor` on a handle when the parent exits the state, `xstate.error.actor`.

## API

- `actor` is now a read-only facade `{ id, getSnapshot() }`, deprecated. There is no live
  root actor to send to. Use `snapshot` (new) or `send()`.
- `onStart` is async. `onJob` and `onJobError` are gone: Lifecycle runs no jobs for the machine.
- The host class must not define `alarm()`. Attach other `durability` helpers with
  `{ context: ctx }`; they share the scheduler the machine created.
- Storage: `xstate:actor` now holds `{ checkpoint, timers, seq, inbox, deadLetters }`; the
  journal lives in `xstate_journal`. The old `{ snapshot, ... }` shape still restores (as a bare snapshot).
- Journal kind `delivered` is now `sent` (written with the transition, not after delivery).
  `delivered` stays in the type for entries written before.
- `actors` is typed from the machine's `setup({ actors })`: unknown keys and actors with other
  input or output types are errors.
- Machines must be pure. Read time from the event (`at` on Durable Bank's commands), or
  stamp it in the action that sends the message, never in a transition.

## Open questions

- Actions with external effects (`terminateWorkflow`, `hold`) run during
  `executeEffects`, before the commit. A failed commit cannot undo them. Same as before.
- `machineId` / `machineVersion` are not checked on restore, and `executionId` is not pinned.
  Neither matters while nothing is journaled by effect id.
- A root that reaches `status: "error"` is persisted as is; nothing alerts.
- Is a remote child worth it here? Spawned children work co-located. A remote
  child would need the address mapping, a completion API and per-child placement
  that `xstate/durable` does not have yet.

## Operations and concurrency

`operations` (in `operations.ts`) turns invoked actors into `durability` operations on the same
scheduler, channel `durable-machines`. The provided actor registers `<idempotencyKey>:<try>`
(a no-op when it exists, as after a restart) and waits for `getResult` to settle, woken by the
operation's lifecycle events and every second. `run` returns an Effect or a Promise; attempts
run with `Effect.runPromise(…, { signal })` inside the semaphore permit (if any), and the
timeout (`OperationTimeoutError`) starts only once the permit is held, pauses during `hold` and
resumes with the time left, and never restarts once the attempt has ended.
The scheduler's own attempt timeout is an hour, so every timeout is ours and counts against
`retries`. A failure past `retries` is a `NonRetryableError` subclass named after the error's
`_tag`, so `getResult` keeps the tag and the machine handles it; two spare attempts cover attempts
an eviction cut off.

When a try registers, the settled rows of earlier tries of the same key (`<key>:<n>`) are deleted
from `durability_calls` directly: durability has no per-id delete, and `purgeBefore` would also
abort other running operations. `reset()` purges all, deletes `xstate:last:*`, and writes a new
random `xstate:epoch` (random, so it is new after `deleteAll()` too), passed to `idempotencyKey`.

`operations` is an options object, not a `@durable` decorator on the object's methods, because
the build doesn't lower decorators. With a test `@durableProbe async charge()` in the site's
Worker, `cf build` (cf 1.0.0-rc.1, `@cloudflare/vite-plugin` 2.0.0-rc.1, Vite 8.3.8, target
ES2023) emitted the decorator unchanged in `bundle/index.js`, with no decorator helpers. A
decorator would need its own build transform, or workerd support (not tested).

Limits:

| Scope | Tool | Where |
| --- | --- | --- |
| One object | `concurrency: n` on an operation: an Effect `Semaphore`, held around each attempt | `operations.ts` |
| Many objects | A machine that owns the queue (the bank's `Bank`: `idle` / `clearing`, queue in context) | the machine |

`DurabilitySemaphore` (experimental) was considered for limits across objects. It needs its own
holder Durable Object, the Vite plugin's `exportName` injection and `@durability/transforms`, and
it keeps the queue out of the machine, so the diagram couldn't show why a transfer waits. Use it
when a limit has many permits and groups (say, per-account build concurrency), not for a
one-at-a-time queue.


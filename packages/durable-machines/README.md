# durable-machines

Put an [XState v6](https://stately.ai/docs) machine in a Cloudflare Durable Object. It keeps its state, its timers and its messages to other objects, and you can watch every one of them happen.

**[Docs and live demo](https://durable-machines.ericclemmons.workers.dev/)**

```sh
npm install durable-machines xstate@beta agents effect
```

```ts
import { DurableObject } from "cloudflare:workers";
import type { EventFromLogic } from "xstate";
import { DurableMachine, type Envelope } from "durable-machines";
import { transferMachine } from "./machines/transfer";

export class Transfer extends DurableObject<Env> {
  machine = new DurableMachine(this, transferMachine, {
    input: (id) => ({ transferId: id }),
    actions: {
      toAccount: ({ accountId, event }) => this.machine.deliver("Account", accountId, event),
    },
  });

  send(event: EventFromLogic<typeof transferMachine>, envelope?: Envelope) {
    return this.machine.send(event, envelope);
  }
}
```

```ts
await env.Transfer.getByName("t-42").send({ type: "transfer.cleared" });
```

## What it does

- **State survives.** The machine is saved after every event and restored when the object wakes. It runs on XState's `createDurable`.
- **Timers survive.** `after` and `timeout` wake the object with an alarm, even after eviction.
- **Running children restart.** While an invoked promise or callback runs, an alarm wakes the object every 10 s. If the object was evicted, restoring it starts the child again, so make its work safe to repeat.
- **Messages aren't lost or repeated.** `deliver()` writes the message in the same transaction as the state that sent it, and receivers drop repeats.
- **Failures come back.** A message that can't be delivered returns to the sender as `outbox.failed`.
- **You can watch it.** Every object streams its machine, state and messages over a WebSocket.

## Exports

| Import | What |
| --- | --- |
| `durable-machines` | `DurableMachine`, Durable Object call helpers |
| `durable-machines/protocol` | Types and Effect schemas for the WebSocket protocol clients use |
| `durable-machines/clock` | A debugger clock that holds messages until you step |
| `durable-machines/graph` | Checks that a machine's diagram shows every transition, and reads the conditions on each one |

## Upgrading to 0.4

- **`deleteWhenDone` is opt-in.** Objects that are already finished when you turn it on start their 30 days on their next start (that's when they record `xstate:done-at`), not from when they finished.
- **A deleted object stays deleted.** It keeps one tombstone key (plus `durability`'s empty tables, recreated when it starts) and rejects messages, so whoever sends to it gets `outbox.failed`. Call `reset()` to use the name again.
- **Commit `machines.lock.json`.** Run `runVersionsCheck` from `durable-machines/versions/cli` in CI; `--write` appends the current versions.

## Upgrading to 0.3

- **The machine owns `alarm()`.** Remove any `alarm()` method from your Durable Object class; the constructor throws if one is there. For scheduled work of your own, attach a `durability` helper with `{ context: this.ctx }`: it joins the machine's scheduler.
- **No way back to 0.2.** After an object starts on 0.3, its waiting messages live in `xstate_outbox` and `durability` owns its alarm. 0.2 reads neither, so those messages would never go out and its timers would never fire. Roll forward instead.
- **No Lifecycle jobs.** `machine.use()` throws for a capability with `onJob`. Schedule with a `durability` helper instead.
- **Nothing to migrate by hand.** Outbox messages waiting as Lifecycle jobs move to the new `xstate_outbox` table on the object's first start and are delivered from there, once.

## Upgrading to 0.2

- **The journal keeps 30 days.** Older entries are trimmed once a day. Keep more with `journal: { maxAgeMs }`, or move them to R2 with `journal: { cold: r2JournalStorage(bucket, ctx) }`.
- **The journal is a `durability` log.** It lives in new `durability_log_*` tables. On its first start, an object moves its old `xstate_journal` table there and drops it. Entries from before the move can't be rewound.
- **`history` is an instance property.** Call `machine.history({ before, limit })` as before; `machine.history.at(seq)` is new and rebuilds the object as of an entry.
- **`durability` is a dependency.** If your app uses `durability` too, it must resolve to the same copy (same major version): two copies in one Worker throw "Another copy of durability is already attached". Check with `pnpm why durability` (or `npm ls durability`).

See [CHANGELOG.md](./CHANGELOG.md).

> Early work. The API will change. XState v6 is in beta, and this package tracks it.

MIT

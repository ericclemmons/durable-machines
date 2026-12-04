# Checkout

The checkout machine from the [stately.ai](https://stately.ai) home page, on two kinds of Durable Object, each running one XState v6 machine. Add an item, check out, and pay. Watch the Order ask its Payment to charge the card, and the Payment call the payment provider.

```sh
pnpm install   # from the repository root
pnpm dev       # http://localhost:5173/checkout/, with the docs and Durable Bank
pnpm check     # typecheck + graph coverage
pnpm test      # model-based tests against the real Durable Objects
```

## The objects

| Object | One per | Machine | What it does |
| --- | --- | --- | --- |
| `Order/<id>` | checkout | [`order.ts`](src/machines/order.ts) | `idle → cart → address → payment → confirmed`, or `→ declined`, then `RETRY` back to `payment` or `CANCEL` back to `cart`. A confirmed order can still go to `refund`. |
| `Payment/<id>` | order | [`payment.ts`](src/machines/payment.ts) | Takes `payment.charge` from the Order, invokes `chargeCard` (the payment provider) and answers `PAID` or `FAIL`. Takes `payment.refund` and invokes `refundCharge`: `charged → refunding → refunded`. |

- **Conditions:** `CHECKOUT` needs items in the cart, and `SUBMIT` needs a street and a 5-digit postcode. Each is an `if` in the transition, and the diagram shows it on the edge.
- **Test cards:** `4242` goes through, `0002` is declined, and `0119` times out once. Only a decline means "not charged". After a timeout or any other error the Payment waits in `retrying` (an `after` timer: 2 s, doubling up to 5 minutes) and asks again with the same idempotency key. After 8 tries it waits in `unconfirmed`, and the Order shows `unconfirmed` with a **Check again** button (`CHECK_AGAIN`).
- **Retries:** a declined Order takes `RETRY` with another card, which sends a new `payment.charge`.
- **Refunds can fail.** `REFUND` moves the Order to `refund`, a final state, which sends `payment.refund` once. If the provider's refund fails, the Payment goes from `refunding` back to `charged` and keeps the error in `reason`. The Order isn't told and stays in `refund`. Another `payment.refund` tries again as a new try with the same idempotency key (`refundCharge:<chargeId>`), so the money is given back at most once. The page has no button for that.
- **Only the Payment says it's paid.** The page sends commands through the Worker (`POST /checkout/api/orders/<id>`), which looks up prices in the catalog and never sends `PAID` or `FAIL`. Everyone can watch every object over WebSocket.
- **Every hop waits 700 ms** (`pace` in [`objects.ts`](src/worker/objects.ts)) so you can see messages travel.

## Tests

[`test/model.ts`](test/model.ts) gives [`@xstate/test`](https://www.npmjs.com/package/@xstate/test) exact cases for every Order event, and its `testPaths()` plans one path per edge: the shortest way to its source state, then its event. [`test/paths.test.ts`](test/paths.test.ts) replays every path with `testPaths()` against the real Order and Payment objects in workerd, through the Worker, and the runner compares the Order with the model after each step. Each path runs twice: once live, and once with both objects evicted after every step, so each step starts from a restored snapshot.

It also prints `@xstate/test`'s coverage of the plan. After the paths, the test reads every object's journal and fails if a transition the running system can take was never taken, or if one was taken that the model doesn't have (the list of transitions comes from `xstate/graph`). It prints the coverage:

```text
Order: states 7/8, transitions 9/14
  needs a fault, not run here: "payment" -payment.pending-> "unconfirmed"
  needs a fault, not run here: "payment" -outbox.failed-> "declined"
  needs a fault, not run here: "declined" -PAID-> "confirmed"
  needs a fault, not run here: "unconfirmed" -PAID-> "confirmed"
  needs a fault, not run here: "unconfirmed" -FAIL-> "declined"
Payment: states 7/8, transitions 8/11
  needs a fault, not run here: "refunding" -xstate.error.actor-> "charged"
  needs a fault, not run here: "charging" -xstate.error.actor-> "unconfirmed"
  needs a fault, not run here: "unconfirmed" -payment.check-> "charging"
```

[`test/durable.test.ts`](test/durable.test.ts) causes the faults: it crashes every object mid-charge, mid-retry and with a message in the outbox, repeats a message, swaps the Order's `Payment` binding for one that refuses, fails, or loses the answer, makes the provider time out, answer 503 or fail a refund, and checks the refund's second try goes through.

`pnpm probe:durability` ([`scripts/durability-probe.ts`](scripts/durability-probe.ts)) runs checkouts in Miniflare with the payment provider in the Node process, outside the runtime. It kills the runtime while the provider holds the first charge, starts it again on the same storage, and checks there is one charge under one idempotency key and that the Order and Payment agree on it. It also prints the rows written and alarm writes per checkout, counting the alarm writes durability makes inside `storage.transaction()`. It isn't part of `pnpm test`.

## The canvas

The page keeps your orders in this browser and connects to one at a time: its Order and its Payment. [`CheckoutMap.tsx`](src/app/CheckoutMap.tsx) draws both machines, the payment provider as a plain box, and the wires from each object's journal and outbox. Your other orders stack behind the Order; pick one under **Orders**.

## Deploy

This example has no Worker of its own. [`apps/site`](../../apps/site) serves it at `/checkout/`, next to the docs at `/` and Durable Bank at `/bank/`, and routes `/checkout/api/*` to [`src/worker/index.ts`](src/worker/index.ts). The [Checkout](../../apps/docs/src/content/docs/examples/checkout.mdx) docs page embeds it. To deploy, see [Deploy](../../README.md#deploy).

# Checkout

The checkout machine from the [stately.ai](https://stately.ai) home page, on two kinds of Durable Object, each running one XState v6 machine. Add an item, check out, and pay. Watch the Order ask its Payment to charge the card, and the Payment call the payment provider.

```sh
pnpm install   # from the repository root
pnpm dev       # http://localhost:5173/checkout/, with the docs and Durable Bank
pnpm check     # typecheck + graph coverage
```

## The objects

| Object | One per | Machine | What it does |
| --- | --- | --- | --- |
| `Order/<id>` | checkout | [`order.ts`](src/machines/order.ts) | `idle → cart → address → payment → confirmed`, or `→ declined`, then `RETRY` back to `payment` or `CANCEL` back to `cart`. A confirmed order can still go to `refund`. |
| `Payment/<id>` | order | [`payment.ts`](src/machines/payment.ts) | Takes `payment.charge` from the Order, invokes `chargeCard` (the payment provider) and answers `PAID` or `FAIL`. Takes `payment.refund` and invokes `refundCharge`. |

- **Conditions:** `CHECKOUT` needs items in the cart, and `SUBMIT` needs a street and a 5-digit postcode. Each is an `if` in the transition, and the diagram shows it on the edge.
- **Test cards:** `4242` goes through, `0002` is declined, and `0119` times out once. After a timeout the Payment waits 2 s in `retrying` (an `after` timer) and calls the provider again, up to 3 times.
- **Retries:** a declined Order takes `RETRY` with another card, which sends a new `payment.charge`.
- **Only the Payment says it's paid.** The page sends commands through the Worker (`POST /checkout/api/orders/<id>`), which looks up prices in the catalog and never sends `PAID` or `FAIL`. Everyone can watch every object over WebSocket.
- **Provider calls are durable.** `chargeCard` and `refundCharge` are [durability](https://www.npmjs.com/package/durability) operations keyed by order, attempt and try (`durableInvoke` from `durable-machines/durability`). If the Payment restarts mid-charge, the restored invoke reattaches to the same call, and a retry sends the provider the same idempotency key. `pnpm probe:durability` checks this in Miniflare and counts storage writes against `main`'s Payment.
- **Every hop waits 700 ms** (`pace` in [`objects.ts`](src/worker/objects.ts)) so you can see messages travel.

## The canvas

The page keeps your orders in this browser and connects to one at a time: its Order and its Payment. [`CheckoutMap.tsx`](src/app/CheckoutMap.tsx) draws both machines, the payment provider as a plain box, and the wires from each object's journal and outbox. Your other orders stack behind the Order; pick one under **Orders**.

## Deploy

This example has no Worker of its own. [`apps/site`](../../apps/site) serves it at `/checkout/`, next to the docs at `/` and Durable Bank at `/bank/`, and routes `/checkout/api/*` to [`src/worker/index.ts`](src/worker/index.ts). The [Checkout](../../apps/docs/src/content/docs/examples/checkout.mdx) docs page embeds it. To deploy, see [Deploy](../../README.md#deploy).

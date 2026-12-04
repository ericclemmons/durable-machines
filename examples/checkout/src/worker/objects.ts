import { DurableObject } from "cloudflare:workers";
import { createAsyncLogic, type EventFromLogic } from "xstate";
import { DurableMachine } from "durable-machines";
import type { Envelope } from "durable-machines/protocol";
import { orderMachine } from "../machines/order";
import { paymentMachine } from "../machines/payment";
import { TIMEOUT, type Card } from "../machines/schema";

/** Each hop between objects waits this long, so you can watch it travel. */
const PACE = 700;
/** How long the pretend payment provider takes to answer. */
const PROVIDER_MS = 1_200;

/** A stand-in for a payment provider's API, with its test cards. */
async function provider(call: "charge" | "refund", card?: Card, tries = 0) {
  await scheduler.wait(PROVIDER_MS);
  if (card === "0002") throw new Error("Card declined by the bank");
  // The flaky card times out on its first call, then goes through.
  if (card === "0119" && tries === 0) throw new Error(`${TIMEOUT}: no answer in time`);
  return `${call === "charge" ? "ch" : "re"}_${crypto.randomUUID().slice(0, 8)}`;
}

/** One per checkout. Visitors only watch it over WebSocket; commands go through the Worker. */
export class Order extends DurableObject<Env> {
  readonly machine = new DurableMachine(this, orderMachine, {
    input: (orderId) => ({ orderId }),
    // One order, one trace: every message it causes, in any object, carries the order id.
    traceId: (_event, orderId) => orderId,
    actions: { toPayment: (event) => this.machine.deliver("Payment", event.orderId, event) },
    pace: PACE,
    // A refunded order is final: its storage goes 30 days later.
    deleteWhenDone: true,
  });

  send(event: EventFromLogic<typeof orderMachine>, envelope?: Envelope) {
    return this.machine.send(event, envelope);
  }

  view() {
    return this.machine.view();
  }
}

/** One per order: charges and refunds it at the payment provider, and tells the Order how that went. */
export class Payment extends DurableObject<Env> {
  // Annotated: the actors read this.machine, which would make the type circular.
  readonly machine: DurableMachine<typeof paymentMachine> = new DurableMachine(this, paymentMachine, {
    input: (orderId) => ({ orderId }),
    actors: {
      chargeCard: createAsyncLogic({
        run: async ({ input }: { input: { orderId: string; amount: number; card: Card; attempt: number; tries: number } }) => {
          await this.machine.hold("provider", "charge card");
          return { chargeId: await provider("charge", input.card, input.tries) };
        },
      }),
      refundCharge: createAsyncLogic({
        run: async ({ input: _ }: { input: { chargeId: string } }) => {
          await this.machine.hold("provider", "refund");
          return { refundId: await provider("refund") };
        },
      }),
    },
    actions: { toOrder: ({ orderId, event }) => this.machine.deliver("Order", orderId, event) },
    pace: PACE,
  });

  send(event: EventFromLogic<typeof paymentMachine>, envelope?: Envelope) {
    return this.machine.send(event, envelope);
  }

  view() {
    return this.machine.view();
  }
}

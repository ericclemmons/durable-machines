import { DurableObject } from "cloudflare:workers";
import { Durability, NonRetryableError, type DurableCall } from "durability";
import type { EventFromLogic } from "xstate";
import { DurableMachine } from "durable-machines";
import type { Envelope } from "durable-machines/protocol";
import { orderMachine } from "../machines/order";
import { paymentMachine } from "../machines/payment";
import { TIMEOUT, type Card } from "../machines/schema";

/** Each hop between objects waits this long, so you can watch it travel. */
const PACE = 700;
/** How long the pretend payment provider takes to answer. */
const PROVIDER_MS = 1_200;

type ChargeInput = { orderId: string; amount: number; card: Card; attempt: number; tries: number };
export type ProviderRequest = { orderId?: string; card?: Card; tries?: number; idempotencyKey: string; signal: AbortSignal };

/** A stand-in for a payment provider's API, with its test cards. A real one would dedupe by `idempotencyKey`. */
async function fakeProvider(call: "charge" | "refund", { card, tries = 0 }: ProviderRequest) {
  await scheduler.wait(PROVIDER_MS);
  if (card === "0002") throw new Error("Card declined by the bank");
  // The flaky card times out on its first call, then goes through.
  if (card === "0119" && tries === 0) throw new Error(`${TIMEOUT}: no answer in time`);
  return `${call === "charge" ? "ch" : "re"}_${crypto.randomUUID().slice(0, 8)}`;
}

/** The payment provider. The durability probe swaps `call` for one that counts calls. */
export const paymentProvider = { call: fakeProvider };

/** One per checkout. Visitors only watch it over WebSocket; commands go through the Worker. */
export class Order extends DurableObject<Env> {
  readonly machine = new DurableMachine(this, orderMachine, {
    input: (orderId) => ({ orderId }),
    // One order, one trace: every message it causes, in any object, carries the order id.
    traceId: (_event, orderId) => orderId,
    actions: { toPayment: (event) => this.machine.deliver("Payment", event.orderId, event) },
    pace: PACE,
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
  // The machine invokes `chargeCard` and `refundCharge` by name; these handlers of the same
  // names run them as durable operations. A restart reattaches to the call instead of calling again.
  readonly #ops = new Durability({
    context: this.ctx,
    channel: "payment",
    handlers: {
      chargeCard: (call: DurableCall<ChargeInput>) => this.#charge(call),
      refundCharge: (call: DurableCall<{ chargeId: string }>) => this.#refund(call),
    },
    // Attempts the object lost (eviction, a hung call) are retried with the same key. The statechart's `retrying` stays the visible retry.
    attemptTimeoutMs: 10_000,
    retries: { maxAttempts: 3 },
  });

  // Annotated: the toOrder action reads this.machine, which would make the type circular.
  readonly machine: DurableMachine<typeof paymentMachine> = new DurableMachine(this, paymentMachine, {
    input: (orderId) => ({ orderId }),
    durable: this.#ops,
    actions: { toOrder: ({ orderId, event }) => this.machine.deliver("Order", orderId, event) },
    pace: PACE,
  });

  async #charge({ id, payload, signal }: DurableCall<ChargeInput>) {
    await this.machine.hold("provider", "charge card");
    try {
      const { orderId, card, tries } = payload;
      return { chargeId: await paymentProvider.call("charge", { orderId, card, tries, idempotencyKey: id, signal }) };
    } catch (error) {
      // A decline or a timeout is the statechart's decision, not a failure for durability to retry.
      throw new NonRetryableError(error instanceof Error ? error.message : String(error));
    }
  }

  async #refund({ id, signal }: DurableCall<{ chargeId: string }>) {
    await this.machine.hold("provider", "refund");
    try {
      return { refundId: await paymentProvider.call("refund", { idempotencyKey: id, signal }) };
    } catch (error) {
      throw new NonRetryableError(error instanceof Error ? error.message : String(error));
    }
  }

  send(event: EventFromLogic<typeof paymentMachine>, envelope?: Envelope) {
    return this.machine.send(event, envelope);
  }

  view() {
    return this.machine.view();
  }
}

import { DurableObject } from "cloudflare:workers";
import { Durability, NonRetryableError, type DurableCall } from "durability";
import type { EventFromLogic } from "xstate";
import { DurableMachine } from "durable-machines";
import { durableInvoke, LifecycleScheduler } from "durable-machines/durability";
import type { Envelope } from "durable-machines/protocol";
import { orderMachine } from "../machines/order";
import { paymentMachine } from "../machines/payment";
import { TIMEOUT, type Card } from "../machines/schema";

/** Each hop between objects waits this long, so you can watch it travel. */
const PACE = 700;
/** How long the pretend payment provider takes to answer. */
const PROVIDER_MS = 1_200;

type ChargeInput = { orderId: string; amount: number; card: Card; attempt: number; tries: number };
export type ProviderRequest = { card?: Card; tries?: number; idempotencyKey: string; signal: AbortSignal };

/** A stand-in for a payment provider's API, with its test cards. A real one would dedupe by `idempotencyKey`. */
async function provider(call: "charge" | "refund", { card, tries = 0 }: ProviderRequest) {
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
  // Annotated: the actors read this.machine, which would make the type circular.
  readonly machine: DurableMachine<typeof paymentMachine> = new DurableMachine(this, paymentMachine, {
    input: (orderId) => ({ orderId }),
    actors: {
      // Each provider call is a durable operation. A restart reattaches to it by key instead of calling again.
      chargeCard: durableInvoke(
        () => ({ machine: this.machine, ops: this.#ops, op: this.#ops.charge }),
        (input) => `charge:${input.orderId}:${input.attempt}:${input.tries}`,
      ),
      refundCharge: durableInvoke(() => ({ machine: this.machine, ops: this.#ops, op: this.#ops.refund }), ({ chargeId }) => `refund:${chargeId}`),
    },
    actions: { toOrder: ({ orderId, event }) => this.machine.deliver("Order", orderId, event) },
    pace: PACE,
  });

  readonly #ops = new Durability({
    scheduler: new LifecycleScheduler(this.machine, this.ctx).scheduler,
    channel: "payment",
    handlers: {
      charge: async ({ id, payload, signal }: DurableCall<ChargeInput>) => {
        await this.machine.hold("provider", "charge card");
        return { chargeId: await this.#call("charge", { card: payload.card, tries: payload.tries, idempotencyKey: id, signal }) };
      },
      refund: async ({ id, signal }: DurableCall<{ chargeId: string }>) => {
        await this.machine.hold("provider", "refund");
        return { refundId: await this.#call("refund", { idempotencyKey: id, signal }) };
      },
    },
    // Attempts the object lost (eviction, a hung call) are retried with the same key. The statechart's `retrying` stays the visible retry.
    attemptTimeoutMs: 10_000,
    retries: { maxAttempts: 3 },
  });

  /** The provider's answers are decisions for the machine, not failures for durability to retry. */
  async #call(call: "charge" | "refund", request: ProviderRequest) {
    try {
      return await this.provider(call, request);
    } catch (error) {
      throw new NonRetryableError(error instanceof Error ? error.message : String(error));
    }
  }

  /** The payment provider. The durability probe replaces it with one that counts calls. */
  protected provider(call: "charge" | "refund", request: ProviderRequest): Promise<string> {
    return provider(call, request);
  }

  send(event: EventFromLogic<typeof paymentMachine>, envelope?: Envelope) {
    return this.machine.send(event, envelope);
  }

  view() {
    return this.machine.view();
  }
}

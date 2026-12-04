import { Schema } from "effect";
import { SendResult } from "durable-machines/protocol";

const post = async (path: string, body: Record<string, unknown>): Promise<unknown> => {
  const response = await fetch(`/checkout/api/orders/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return response.json();
};

const decodeSend = Schema.decodeUnknownSync(SendResult);
const FaultResult = Schema.Union([
  Schema.Struct({ ok: Schema.Literal(true), active: Schema.NullOr(Schema.Struct({ mode: Schema.Literals(["overloaded", "retryable"]), until: Schema.Number })) }),
  Schema.Struct({ ok: Schema.Literal(false), error: Schema.String }),
]);
const decodeFault = Schema.decodeUnknownSync(FaultResult);
const decodeOk = Schema.decodeUnknownSync(Schema.Union([Schema.Struct({ ok: Schema.Literal(true) }), Schema.Struct({ ok: Schema.Literal(false), error: Schema.String })]));

export type FaultMode = "overloaded" | "retryable";

/** Send a command to an order through the Worker. */
export const command = async (orderId: string, body: Record<string, unknown>) => decodeSend(await post(encodeURIComponent(orderId), body));

/** Make the order's Payment fail every message for `seconds`. `null` ends it. */
export const setFault = async (orderId: string, mode: FaultMode | null, seconds: number) =>
  decodeFault(await post(`${encodeURIComponent(orderId)}/fault`, { mode, seconds }));

/** The debugger clock for the order's Order and Payment: `0` is Instant, the page's default is 700 ms a hop. */
export const setPace = async (orderId: string, pace: number) => decodeOk(await post(`${encodeURIComponent(orderId)}/clock`, { pace }));

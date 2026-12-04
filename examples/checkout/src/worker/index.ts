import { Option, Schema } from "effect";
import type { EventFromLogic } from "xstate";
import type { orderMachine } from "../machines/order";
import { Address, CATALOG, Card } from "../machines/schema";
import { FaultMode } from "./fault";

export { Order, Payment } from "./objects";

/** What the page may ask an Order to do. Only the Payment sends `PAID` and `FAIL`. */
const Command = Schema.Union([
  Schema.Struct({ type: Schema.Literal("ADD_ITEM"), sku: Schema.String }),
  Schema.Struct({ type: Schema.Literal("SUBMIT"), address: Address, card: Card }),
  Schema.Struct({ type: Schema.Literal("RETRY"), card: Card }),
  Schema.Struct({ type: Schema.Literals(["EMPTY", "CHECKOUT", "CANCEL", "REFUND", "CHECK_AGAIN"]) }),
]);
type Command = typeof Command.Type;

/** Make the order's Payment fail for a while (`mode: null` ends it), to watch the Order's outbox. */
const FaultRequest = Schema.Struct({ mode: Schema.NullOr(FaultMode), seconds: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 300 })) });

/** The debugger clock's speed for the order's objects, in ms per hop: 0 is Instant. */
const ClockRequest = Schema.Struct({ pace: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 10_000 })) });

/** A request body decoded with `schema`, or undefined when it isn't valid JSON or doesn't match. */
const bodyOf = async <A>(request: Request, schema: Schema.Decoder<A>): Promise<A | undefined> => {
  const json: unknown = await request.json().catch(() => undefined);
  return Option.getOrUndefined(Schema.decodeUnknownOption(schema)(json));
};

/** The event a command sends. Items come from the catalog, so the price is the shop's. */
function eventOf(command: Command): EventFromLogic<typeof orderMachine> | string {
  if (command.type !== "ADD_ITEM") return command;
  const item = CATALOG[command.sku];
  return item ? { type: "ADD_ITEM", item } : `Unknown item "${command.sku}"`;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/checkout/api/orders" && request.method === "POST") {
      return Response.json({ orderId: crypto.randomUUID().slice(0, 6) });
    }

    // Orders take commands only through here: WebSocket clients just watch.
    const [, , , , orderId, action] = url.pathname.split("/");
    if (url.pathname.startsWith("/checkout/api/orders/") && orderId && request.method === "POST") {
      const name = decodeURIComponent(orderId);
      if (action === "fault") {
        const body = await bodyOf(request, FaultRequest);
        if (!body) return Response.json({ ok: false, error: "Invalid fault" }, { status: 400 });
        return Response.json({ ok: true, active: await env.Payment.getByName(name).setFault(body.mode, body.seconds) });
      }
      if (action === "clock") {
        const body = await bodyOf(request, ClockRequest);
        if (!body) return Response.json({ ok: false, error: "Invalid clock" }, { status: 400 });
        const settings = { playing: true, pace: body.pace };
        await Promise.all([env.Order.getByName(name).setClock(settings), env.Payment.getByName(name).setClock(settings)]);
        return Response.json({ ok: true });
      }
      if (action !== undefined) return new Response("Not found", { status: 404 });
      const command = await bodyOf(request, Command);
      if (!command) return Response.json({ ok: false, error: "Invalid command" }, { status: 400 });
      const event = eventOf(command);
      if (typeof event === "string") return Response.json({ ok: false, error: event }, { status: 400 });
      return Response.json(await env.Order.getByName(name).send(event));
    }

    if (url.pathname.startsWith("/checkout/api/view/")) {
      const [, , , , kind, name] = url.pathname.split("/");
      const namespace = kind === "payment" ? env.Payment : env.Order;
      return Response.json(await namespace.getByName(decodeURIComponent(name ?? "")).view());
    }

    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;

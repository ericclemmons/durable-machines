import { Option, Schema } from "effect";
import type { EventFromLogic } from "xstate";
import type { orderMachine } from "../machines/order";
import { Address, CATALOG, Card } from "../machines/schema";

export { Order, Payment } from "./objects";

/** What the page may ask an Order to do. Only the Payment sends `PAID` and `FAIL`. */
const Command = Schema.Union([
  Schema.Struct({ type: Schema.Literal("ADD_ITEM"), sku: Schema.String }),
  Schema.Struct({ type: Schema.Literal("SUBMIT"), address: Address, card: Card }),
  Schema.Struct({ type: Schema.Literal("RETRY"), card: Card }),
  Schema.Struct({ type: Schema.Literals(["EMPTY", "CHECKOUT", "CANCEL", "REFUND", "CHECK_AGAIN"]) }),
]);
type Command = typeof Command.Type;

/** A request body as a command, or undefined when it isn't valid JSON or isn't a command. */
const commandOf = async (request: Request): Promise<Command | undefined> => {
  const json: unknown = await request.json().catch(() => undefined);
  return Option.getOrUndefined(Schema.decodeUnknownOption(Command)(json));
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
    const [, , , , orderId] = url.pathname.split("/");
    if (url.pathname.startsWith("/checkout/api/orders/") && orderId && request.method === "POST") {
      const command = await commandOf(request);
      if (!command) return Response.json({ ok: false, error: "Invalid command" }, { status: 400 });
      const event = eventOf(command);
      if (typeof event === "string") return Response.json({ ok: false, error: event }, { status: 400 });
      return Response.json(await env.Order.getByName(decodeURIComponent(orderId)).send(event));
    }

    if (url.pathname.startsWith("/checkout/api/view/")) {
      const [, , , , kind, name] = url.pathname.split("/");
      const namespace = kind === "payment" ? env.Payment : env.Order;
      return Response.json(await namespace.getByName(decodeURIComponent(name ?? "")).view());
    }

    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;

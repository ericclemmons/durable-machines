import type { EventFromLogic } from "xstate";
import type { orderMachine } from "../machines/order";
import { CATALOG, type Address, type Card } from "../machines/schema";

export { Order, Payment } from "./objects";

/** What the page may ask an Order to do. Only the Payment sends `PAID` and `FAIL`. */
type Command =
  | { type: "ADD_ITEM"; sku: string }
  | { type: "SUBMIT"; address: Address; card: Card }
  | { type: "RETRY"; card: Card }
  | { type: "EMPTY" | "CHECKOUT" | "CANCEL" | "REFUND" };

const COMMANDS = new Set(["ADD_ITEM", "SUBMIT", "RETRY", "EMPTY", "CHECKOUT", "CANCEL", "REFUND"]);

/** The event a command sends. Items come from the catalog, so the price is the shop's. */
function eventOf(command: Command): EventFromLogic<typeof orderMachine> | string {
  if (!COMMANDS.has(command.type)) return `Unknown command "${command.type}"`;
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
      const event = eventOf(await request.json<Command>());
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

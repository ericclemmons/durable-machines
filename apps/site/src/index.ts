import { routeAgentRequest } from "agents/routing";
import bank from "@durable-machines/example-bank/worker";
import checkout from "@durable-machines/example-checkout/worker";

export { Bank, BankAccount, Transfer } from "@durable-machines/example-bank/worker";
export { Order, Payment } from "@durable-machines/example-checkout/worker";

// Each example owns the paths under its own prefix. WebSocket clients of both connect at /agents/*.
export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    if (pathname.startsWith("/bank/")) return bank.fetch(request, env, ctx);
    if (pathname.startsWith("/checkout/")) return checkout.fetch(request, env);
    return (await routeAgentRequest(request, env)) ?? new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;

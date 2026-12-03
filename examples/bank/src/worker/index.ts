import { Option, Schema } from "effect";

export { Bank, BankAccount, Transfer } from "./objects";

// The machine checks the amount's range, so its answer explains a bad one.
const Amount = Schema.Number;
const Action = Schema.Union([
  Schema.Struct({ action: Schema.Literals(["deposit", "withdraw"]), amount: Amount }),
  Schema.Struct({ action: Schema.Literal("send"), amount: Amount, to: Schema.String }),
  Schema.Struct({ action: Schema.Literals(["freeze", "unfreeze", "reset"]) }),
]);

/** A request body as an action, or undefined when it isn't valid JSON or isn't an action. */
const actionOf = async (request: Request) => {
  const json: unknown = await request.json().catch(() => undefined);
  return Option.getOrUndefined(Schema.decodeUnknownOption(Action)(json));
};

/** Your account is named by your IP address, so it's the same account on every device behind it. */
const accountOf = (request: Request) => request.headers.get("CF-Connecting-IP") ?? "127.0.0.1";

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === "/bank/api/me" && request.method === "GET") {
      const accountId = accountOf(request);
      ctx.waitUntil(env.Bank.getByName("global").send({ type: "account.seen", accountId }));
      return Response.json({ accountId });
    }

    // Only your own account takes commands, and only through here: WebSocket clients just watch.
    if (url.pathname === "/bank/api/me" && request.method === "POST") {
      const accountId = accountOf(request);
      const account = env.BankAccount.getByName(accountId);
      const input = await actionOf(request);
      if (!input) return Response.json({ ok: false, error: "Invalid action" }, { status: 400 });
      const at = Date.now();
      if (input.action === "reset") {
        await account.reset();
        return Response.json({ ok: true, value: "active" });
      }
      const event =
        input.action === "send"
          ? { type: "transfer.send" as const, transferId: crypto.randomUUID().slice(0, 8), to: input.to, amount: input.amount, at }
          : input.action === "deposit" || input.action === "withdraw"
            ? { type: input.action, amount: input.amount, at }
            : { type: input.action };
      return Response.json(await account.send(event));
    }

    if (url.pathname.startsWith("/bank/api/view/")) {
      const [, , , , kind, name] = url.pathname.split("/");
      const namespace = kind === "transfer" ? env.Transfer : kind === "bank" ? env.Bank : env.BankAccount;
      return Response.json(await namespace.getByName(decodeURIComponent(name ?? "")).view());
    }

    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;

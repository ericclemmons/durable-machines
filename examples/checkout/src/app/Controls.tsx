import { Badge, Banner, Button, Input, Select, Text } from "@cloudflare/kumo";
import { ArrowCounterClockwiseIcon, ArrowsClockwiseIcon, ArrowUUpLeftIcon, CreditCardIcon, PlusIcon, ShoppingCartIcon, TrashIcon, WarningIcon, XIcon } from "@phosphor-icons/react";
import { useEffect, useState } from "react";
import { Schema } from "effect";
import type { SendResult } from "durable-machines/protocol";
import { formatValue, Notice, usePinned, useView, type NoticeValue } from "@durable-machines/inspector";
import { totalOf } from "../machines/order";
import { CATALOG, OrderContext, type Card, type Item } from "../machines/schema";

const decodeContext = Schema.decodeUnknownSync(OrderContext);

const CARDS: Record<Card, string> = {
  "4242": "•••• 4242 · goes through",
  "0002": "•••• 0002 · declined",
  "0119": "•••• 0119 · times out once",
};

const command = async (orderId: string, body: Record<string, unknown>): Promise<SendResult> => {
  const response = await fetch(`/checkout/api/orders/${encodeURIComponent(orderId)}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return response.json();
};

/** The order you're looking at, your other orders, and the commands the order takes in its current state. */
export function Controls({ orderId, orders, onPick, onNew }: { orderId: string; orders: string[]; onPick: (orderId: string) => void; onNew: () => void }) {
  const { view } = useView("Order", orderId);
  const [street, setStreet] = useState("101 Townsend St");
  const [postcode, setPostcode] = useState("94107");
  const [card, setCard] = useState<Card>("4242");
  const [notice, setNotice] = useState<NoticeValue>();
  const [busy, setBusy] = useState(false);
  // Viewing an earlier event: the controls show the past, so they act only on the live order.
  const past = usePinned() !== undefined;
  useEffect(() => setNotice(undefined), [orderId]);

  const context = view && decodeContext(view.root.context);
  const value = String(view?.root.value ?? "");
  const items = context?.items ?? [];

  const run = async (body: Record<string, unknown>) => {
    setBusy(true);
    try {
      const result = await command(orderId, body);
      setNotice(result.ok ? { ok: true, text: `${String(body.type)} → ${formatValue(result.value)}` } : { ok: false, text: result.error });
    } catch (error) {
      setNotice({ ok: false, text: String(error) });
    } finally {
      setBusy(false);
    }
  };
  const can = (...states: string[]) => !busy && !past && states.includes(value);

  return (
    <footer className="grid gap-2.5 border-t border-kumo-line bg-kumo-elevated p-3">
      <div className="flex items-end gap-1.5">
        <Select label="Orders" value={orderId} onValueChange={(v) => onPick(String(v))} renderValue={(v) => `Order #${String(v)}`} className="min-w-0 flex-1">
          {orders.map((o) => (
            <Select.Option key={o} value={o}>
              Order #{o}
            </Select.Option>
          ))}
        </Select>
        <Button size="sm" variant="secondary" icon={PlusIcon} onClick={onNew}>
          New order
        </Button>
      </div>
      <div className="flex items-center gap-2">
        <div className="grid min-w-0 leading-tight">
          <Text size="xs" variant="secondary">
            {items.length ? items.map((i) => i.name).join(", ") : "Nothing in the cart"}
          </Text>
          <span className="text-2xl font-semibold tabular-nums text-kumo-strong">${totalOf(items)}</span>
        </div>
        <span className="ml-auto flex items-center gap-1.5">
          {(context?.attempts ?? 0) > 1 && <Badge variant="purple">Attempt {context?.attempts}</Badge>}
          <Badge variant={value === "confirmed" ? "green" : value === "declined" ? "red" : "orange"}>{formatValue(view?.root.value) || "…"}</Badge>
        </span>
      </div>
      {context?.notice && <Banner size="sm" variant="error" icon={<WarningIcon />} description={context.notice} />}
      {past && (
        <Text size="xs" variant="secondary">
          Viewing an earlier event. Go back to live to act.
        </Text>
      )}
      <div className="flex flex-wrap gap-1.5">
        {Object.values(CATALOG).map((item) => (
          <Button key={item.sku} size="sm" variant="secondary" icon={PlusIcon} disabled={!can("idle", "cart")} onClick={() => void run({ type: "ADD_ITEM", sku: item.sku })}>
            {item.name} ${item.price}
          </Button>
        ))}
      </div>
      <div className="flex flex-wrap gap-1.5">
        <Button size="sm" variant="secondary" icon={TrashIcon} disabled={!can("cart")} onClick={() => void run({ type: "EMPTY" })}>
          Empty
        </Button>
        <Button size="sm" variant="primary" icon={ShoppingCartIcon} disabled={!can("cart")} onClick={() => void run({ type: "CHECKOUT" })}>
          Checkout
        </Button>
      </div>
      <div className="flex items-end gap-1.5">
        <div className="min-w-0 flex-1">
          <Input size="sm" label="Street" value={street} onChange={(e) => setStreet(e.target.value)} />
        </div>
        <div className="w-24 shrink-0">
          <Input size="sm" label="Postcode" value={postcode} onChange={(e) => setPostcode(e.target.value)} className="w-full" />
        </div>
      </div>
      <div className="flex items-end gap-1.5">
        <Select label="Card" value={card} onValueChange={(v) => setCard(v as Card)} renderValue={(v) => CARDS[v as Card]} className="min-w-0 flex-1">
          {(Object.keys(CARDS) as Card[]).map((c) => (
            <Select.Option key={c} value={c}>
              {CARDS[c]}
            </Select.Option>
          ))}
        </Select>
        <Button size="sm" variant="primary" icon={CreditCardIcon} disabled={!can("address")} onClick={() => void run({ type: "SUBMIT", address: { street, postcode }, card })}>
          Submit
        </Button>
      </div>
      <div className="flex flex-wrap gap-1.5">
        <Button size="sm" variant="primary" icon={ArrowCounterClockwiseIcon} disabled={!can("declined")} onClick={() => void run({ type: "RETRY", card })}>
          Retry with this card
        </Button>
        <Button size="sm" variant="secondary" icon={XIcon} disabled={!can("declined")} onClick={() => void run({ type: "CANCEL" })}>
          Cancel
        </Button>
        <Button size="sm" variant="secondary" icon={ArrowsClockwiseIcon} disabled={!can("unconfirmed")} onClick={() => void run({ type: "CHECK_AGAIN" })}>
          Check again
        </Button>
        <Button size="sm" variant="secondary-destructive" icon={ArrowUUpLeftIcon} disabled={!can("confirmed")} onClick={() => void run({ type: "REFUND" })}>
          Refund
        </Button>
      </div>
      <Notice value={notice} />
    </footer>
  );
}

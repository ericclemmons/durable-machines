import { Badge, Banner, Button, Input, Select, Text } from "@cloudflare/kumo";
import {
  ArrowCounterClockwiseIcon,
  ArrowsClockwiseIcon,
  ArrowUUpLeftIcon,
  CreditCardIcon,
  LightningIcon,
  PlusIcon,
  ShoppingCartIcon,
  TrashIcon,
  WarningIcon,
  XIcon,
} from "@phosphor-icons/react";
import { useEffect, useState } from "react";
import { Schema } from "effect";
import { formatValue, Notice, usePinned, useView, type NoticeValue } from "@durable-machines/inspector";
import { totalOf } from "../machines/order";
import { CATALOG, OrderContext, type Card } from "../machines/schema";
import { command, setFault, type FaultMode } from "./api";
import { Scenarios } from "./Scenarios";

const decodeContext = Schema.decodeUnknownSync(OrderContext);

const CARDS: Record<Card, string> = {
  "4242": "•••• 4242 · goes through",
  "0002": "•••• 0002 · declined",
  "0119": "•••• 0119 · times out once",
};

const FAULTS: Record<FaultMode, string> = {
  retryable: "Network lost (.retryable)",
  overloaded: "Overloaded (.overloaded)",
};
const FAULT_SECONDS = [5, 10, 30, 60];

/** Seconds left until `until`, ticking while there are any. */
function useSecondsLeft(until: number | undefined) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!until) return;
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, [until]);
  return until ? Math.max(0, Math.ceil((until - now) / 1000)) : 0;
}

/** The order you're looking at, your other orders, and the commands the order takes in its current state. */
export function Controls({
  orderId,
  orders,
  onPick,
  onNew,
}: {
  orderId: string;
  orders: string[];
  onPick: (orderId: string) => void;
  onNew: () => Promise<string | undefined>;
}) {
  const { view } = useView("Order", orderId);
  const [street, setStreet] = useState("101 Townsend St");
  const [postcode, setPostcode] = useState("94107");
  const [card, setCard] = useState<Card>("4242");
  const [notice, setNotice] = useState<NoticeValue>();
  const [busy, setBusy] = useState(false);
  const [faultMode, setFaultMode] = useState<FaultMode>("retryable");
  const [faultSeconds, setFaultSeconds] = useState(10);
  const [faultUntil, setFaultUntil] = useState<number>();
  const faultLeft = useSecondsLeft(faultUntil);
  // Viewing an earlier event: the controls show the past, so they act only on the live order.
  const past = usePinned() !== undefined;
  useEffect(() => {
    setNotice(undefined);
    setFaultUntil(undefined);
  }, [orderId]);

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
  const fault = async (mode: FaultMode | null) => {
    try {
      const result = await setFault(orderId, mode, mode ? faultSeconds : 0);
      if (!result.ok) return setNotice({ ok: false, text: result.error });
      setFaultUntil(result.active?.until);
      setNotice({ ok: true, text: result.active ? `Payment/${orderId} fails with ${FAULTS[result.active.mode]} for ${faultSeconds} s` : `Payment/${orderId} answers again` });
    } catch (error) {
      setNotice({ ok: false, text: String(error) });
    }
  };

  return (
    <footer className="grid gap-2.5 border-t border-kumo-line bg-kumo-elevated p-3">
      <Scenarios orderId={orderId} onNew={onNew} disabled={busy || past} />
      <div className="flex items-end gap-1.5">
        <Select label="Orders" value={orderId} onValueChange={(v) => onPick(String(v))} renderValue={(v) => `Order #${String(v)}`} className="min-w-0 flex-1">
          {orders.map((o) => (
            <Select.Option key={o} value={o}>
              Order #{o}
            </Select.Option>
          ))}
        </Select>
        <Button size="sm" variant="secondary" icon={PlusIcon} onClick={() => void onNew()}>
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
      <div className="flex items-center gap-1.5">
        <Select
          aria-label="How the Payment fails"
          value={faultMode}
          onValueChange={(v) => setFaultMode(v as FaultMode)}
          renderValue={(v) => FAULTS[v as FaultMode]}
          className="min-w-0 flex-1"
        >
          {(Object.keys(FAULTS) as FaultMode[]).map((m) => (
            <Select.Option key={m} value={m}>
              {FAULTS[m]}
            </Select.Option>
          ))}
        </Select>
        <Select aria-label="For how long" value={faultSeconds} onValueChange={(v) => setFaultSeconds(Number(v))} renderValue={(v) => `${String(v)} s`} className="w-20 shrink-0">
          {FAULT_SECONDS.map((n) => (
            <Select.Option key={n} value={n}>
              {n} s
            </Select.Option>
          ))}
        </Select>
        {faultLeft > 0 ? (
          <Button size="sm" variant="secondary" icon={XIcon} disabled={past} onClick={() => void fault(null)}>
            Stop · {faultLeft} s
          </Button>
        ) : (
          <Button size="sm" variant="secondary-destructive" icon={LightningIcon} disabled={past} onClick={() => void fault(faultMode)}>
            Fail Payment
          </Button>
        )}
      </div>
      <Notice value={notice} />
    </footer>
  );
}

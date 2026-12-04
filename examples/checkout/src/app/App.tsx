import { Button, Sidebar, Text } from "@cloudflare/kumo";
import { ShikiProvider } from "@cloudflare/kumo/code";
import { ShoppingCartIcon, SidebarSimpleIcon } from "@phosphor-icons/react";
import { Option, Schema } from "effect";
import { useEffect, useRef, useState } from "react";
import type { MachineView } from "durable-machines/protocol";
import { EventPanel, setPinned, setSelectedNode, useMachine, type Busy, type Running } from "@durable-machines/inspector";
import { CheckoutMap } from "./CheckoutMap";
import { Controls } from "./Controls";

/** How many orders the page remembers. */
const KEEP = 8;
/** Payment states that wait on the provider. */
const CALLING = new Set(["charging", "retrying", "refunding"]);

function Connection({ address }: { address: string }) {
  const [kind = "", ...rest] = address.split("/");
  useMachine(kind, rest.join("/"));
  return null;
}

const decodeOrder = Schema.decodeUnknownSync(Schema.Struct({ orderId: Schema.String }));
// Saved by an older version, or edited by hand: start over rather than fail.
const decodeSaved = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.String)));

const newOrder = async () => {
  const response = await fetch("/checkout/api/orders", { method: "POST" });
  if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
  return decodeOrder(await response.json()).orderId;
};

/** Your orders, newest first, kept in this browser. The one you picked is in the URL (`?order=`). */
function useOrders() {
  const [linked] = useState(() => new URL(location.href).searchParams.get("order") || undefined);
  const [orders, setOrders] = useState<string[]>(() => {
    const saved: ReadonlyArray<string> = Option.getOrElse(decodeSaved(localStorage.getItem("checkout:orders") ?? "[]"), () => []);
    return linked && !saved.includes(linked) ? [linked, ...saved].slice(0, KEEP) : [...saved];
  });
  const [current, setCurrent] = useState<string | undefined>(linked ?? orders[0]);
  const [error, setError] = useState<string>();
  const started = useRef(false);
  useEffect(() => localStorage.setItem("checkout:orders", JSON.stringify(orders)), [orders]);
  // So a reload or a shared link opens the same order.
  useEffect(() => {
    if (!current) return;
    const url = new URL(location.href);
    url.searchParams.set("order", current);
    history.replaceState(null, "", url);
  }, [current]);
  // What you were looking at belongs to the last order.
  const pick = (orderId: string) => {
    setPinned(undefined);
    setSelectedNode(undefined);
    setCurrent(orderId);
  };
  const open = async () => {
    try {
      const orderId = await newOrder();
      setError(undefined);
      setOrders((list) => [orderId, ...list].slice(0, KEEP));
      pick(orderId);
      return orderId;
    } catch (cause) {
      setError(String(cause));
      return undefined;
    }
  };
  useEffect(() => {
    // The first visit opens one order to start with.
    if (started.current || orders.length) return;
    started.current = true;
    void open();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return { orders, current, pick, open, error };
}

const isCalling = (key: string, view: MachineView) => key.startsWith("Payment/") && CALLING.has(String(view.root.value));

const running = (views: Array<[string, MachineView]>): Running[] =>
  views.flatMap(([key, view]) => (isCalling(key, view) ? [{ key: `${key}:provider`, owner: key, value: view.root.value }] : []));

const busy: Busy = isCalling;

export function App() {
  const [open, setOpen] = useState(() => localStorage.getItem("panel:events") !== "closed");
  useEffect(() => localStorage.setItem("panel:events", open ? "open" : "closed"), [open]);
  const orders = useOrders();
  if (!orders.current)
    return orders.error ? (
      <div className="p-8 text-kumo-danger">Couldn't open an order ({orders.error}). Reload to try again.</div>
    ) : (
      <div className="p-8 text-kumo-subtle">Opening an order…</div>
    );
  const order = `Order/${orders.current}`;
  const payment = `Payment/${orders.current}`;
  return (
    <ShikiProvider engine="javascript" languages={["json"]}>
      {/* Remounted per order, so the events and the canvas are about this order only. */}
      <Connection key={order} address={order} />
      <Connection key={payment} address={payment} />
      <Sidebar.Provider
        side="left"
        collapsible="offcanvas"
        resizable
        defaultWidth={420}
        minWidth={340}
        maxWidth={800}
        open={open}
        onOpenChange={setOpen}
        className="isolate h-screen bg-kumo-canvas"
      >
        <Sidebar aria-label="Events">
          <EventPanel
            emptyText="No events yet. Add an item to the cart to see what happens."
            running={running}
            busy={busy}
            header={
              <header className="flex items-center gap-2.5 border-b border-kumo-line px-3 py-2">
                <div className="grid size-7 shrink-0 place-items-center rounded-lg bg-kumo-brand text-white">
                  <ShoppingCartIcon weight="bold" />
                </div>
                <div className="grid min-w-0 leading-tight">
                  <Text as="h1" variant="heading3">
                    Durable checkout
                  </Text>
                  <Text size="xs" variant="secondary">
                    <a className="underline" href="https://github.com/ericclemmons/durable-machines">durable-machines</a> · XState v6 on Durable Objects
                  </Text>
                </div>
                <Button
                  variant="ghost"
                  shape="square"
                  size="sm"
                  icon={SidebarSimpleIcon}
                  aria-label="Hide events"
                  onClick={() => setOpen(false)}
                  className="ml-auto"
                />
              </header>
            }
            footer={<Controls orderId={orders.current} orders={orders.orders} onPick={orders.pick} onNew={orders.open} />}
          />
          <Sidebar.ResizeHandle />
        </Sidebar>
        <main className="relative flex h-screen min-w-0 flex-1 flex-col">
          {!open && (
            <Button
              variant="secondary"
              shape="square"
              size="sm"
              icon={SidebarSimpleIcon}
              aria-label="Show events"
              onClick={() => setOpen(true)}
              className="absolute left-3 top-3 z-20"
            />
          )}
          <CheckoutMap order={order} payment={payment} others={orders.orders.length - 1} />
        </main>
      </Sidebar.Provider>
    </ShikiProvider>
  );
}

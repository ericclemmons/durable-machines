import { Button, Select, Text } from "@cloudflare/kumo";
import { PlayIcon } from "@phosphor-icons/react";
import { useState } from "react";
import { setPinned, setSending, waitUntil } from "@durable-machines/inspector";
import { command, setFault, setPace } from "./api";

type Step = (orderId: string) => Promise<unknown>;
type Scenario = { label: string; hint: string; steps: Step[] };

const send =
  (body: Record<string, unknown>): Step =>
  async (orderId) => {
    const result = await command(orderId, body);
    if (!result.ok) throw new Error(`${String(body.type)}: ${result.error}`);
  };

/** Wait until the Order is in `state`. Gives up after `ms`, so a stuck run says so. */
const until =
  (state: string, ms = 30_000): Step =>
  (orderId) =>
    Promise.race([
      waitUntil((views) => views.get(`Order/${orderId}`)?.root.value === state),
      new Promise((_, reject) => setTimeout(() => reject(new Error(`Order/${orderId} didn't reach ${state} in ${ms / 1000} s`)), ms)),
    ]);

const wait =
  (ms: number): Step =>
  () =>
    new Promise((resolve) => setTimeout(resolve, ms));

const address = { street: "101 Townsend St", postcode: "94107" };
const toPayment = [send({ type: "ADD_ITEM", sku: "mug" }), send({ type: "ADD_ITEM", sku: "sticker" }), send({ type: "CHECKOUT" }), until("address")];

const SCENARIOS: Scenario[] = [
  {
    label: "Happy path",
    hint: "Two items, an address and the 4242 card: charged and confirmed.",
    steps: [...toPayment, send({ type: "SUBMIT", address, card: "4242" }), until("confirmed")],
  },
  {
    label: "Decline, then retry",
    hint: "The 0002 card is declined, so the Order retries with 4242: a new attempt with its own idempotency key.",
    steps: [...toPayment, send({ type: "SUBMIT", address, card: "0002" }), until("declined"), send({ type: "RETRY", card: "4242" }), until("confirmed")],
  },
  {
    label: "Lost answer",
    hint: "The 0119 card is charged, but the answer is lost. The Payment can't know, so it waits and asks again with the same key, and gets the same charge.",
    steps: [...toPayment, send({ type: "SUBMIT", address, card: "0119" }), until("confirmed")],
  },
  {
    label: "Payment unreachable",
    hint: "The Payment throws a retryable error for 6 s. The Order's outbox retries, gives up with outbox.failed and declines. Once the Payment is back, a retry goes through.",
    steps: [
      ...toPayment,
      (orderId) => setFault(orderId, "retryable", 6),
      send({ type: "SUBMIT", address, card: "4242" }),
      until("declined"),
      wait(6_000),
      send({ type: "RETRY", card: "4242" }),
      until("confirmed"),
    ],
  },
];

/** The last row of the events list, so ↑ steps back through the run. */
const focusLastEvent = () => {
  const rows = document.querySelectorAll<HTMLElement>("[data-row]");
  rows[rows.length - 1]?.focus();
};

/**
 * One click plays a scripted run on a new order, with its clock at Instant.
 * Then ↑/↓ in the events list step through it.
 */
export function Scenarios({ orderId: shown, onNew, disabled }: { orderId: string; onNew: () => Promise<string | undefined>; disabled: boolean }) {
  const [choice, setChoice] = useState<number>();
  // Said about the scenario's order only: pick another and it goes.
  const [status, setStatus] = useState<{ ok: boolean; text: string; orderId?: string }>();
  const [running, setRunning] = useState(false);
  const selected = choice === undefined ? undefined : SCENARIOS[choice];

  const run = async (index: number) => {
    const scenario = SCENARIOS[index];
    if (!scenario) return;
    setChoice(index);
    setRunning(true);
    setSending(true);
    setStatus({ ok: true, text: scenario.hint });
    try {
      // A new order is a clean slate: a fresh Order and Payment, with no faults.
      const orderId = await onNew();
      if (!orderId) throw new Error("Couldn't open an order");
      setStatus({ ok: true, text: scenario.hint, orderId });
      const clock = await setPace(orderId, 0);
      if (!clock.ok) throw new Error(clock.error);
      for (const step of scenario.steps) await step(orderId);
      setPinned(undefined);
      focusLastEvent();
      setStatus({ ok: true, text: "Done. Press ↑/↓ in the events to step through it.", orderId });
    } catch (error) {
      setStatus({ ok: false, text: String(error) });
    } finally {
      setSending(false);
      setRunning(false);
    }
  };

  return (
    <div className="grid gap-1">
      <div className="flex items-center gap-1.5">
        <Select
          aria-label="Scenario"
          value={choice ?? null}
          onValueChange={(v) => void run(Number(v))}
          placeholder="Play a scenario on a new order"
          renderValue={() => selected?.label}
          disabled={disabled || running}
          className="min-w-0 flex-1"
        >
          {SCENARIOS.map((s, i) => (
            <Select.Option key={s.label} value={i}>
              {s.label}
            </Select.Option>
          ))}
        </Select>
        <Button size="sm" variant="secondary" icon={PlayIcon} disabled={disabled || running || choice === undefined} onClick={() => choice !== undefined && void run(choice)}>
          Play again
        </Button>
      </div>
      {status && (!status.orderId || status.orderId === shown) && (
        <Text size="xs" variant={status.ok ? "secondary" : "error"}>
          {status.text}
        </Text>
      )}
    </div>
  );
}

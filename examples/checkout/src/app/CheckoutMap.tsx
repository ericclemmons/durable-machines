import { Badge, Text } from "@cloudflare/kumo";
import {
  Canvas,
  Dock,
  formatValue,
  ObjectLabel,
  objectPurpose,
  StateBody,
  stateAt,
  useAllViews,
  useDockOwner,
  useInspected,
  useObjectState,
  wiresFromJournals,
  type Services,
  type SystemPart,
} from "@durable-machines/inspector";

const WORKER = "Worker";
const PROVIDER = "provider";

/** The Payment's invoked actors, as the provider calls they make. */
const SERVICES: Services = {
  chargeCard: { part: PROVIDER, label: "charge card" },
  refundCharge: { part: PROVIDER, label: "refund" },
};

/** A part id for an object address. Node ids are `${part}/${state}`, so a part id has no "/". */
const partId = (address: string) => address.replace("/", "~");
const addressOf = (part: string) => part.replace("~", "/");

/**
 * One order on one canvas: its Order, its Payment and the payment provider the
 * Payment calls, with an object's state docked below. The wires are the messages
 * the journals and outboxes show between objects, plus the provider calls.
 */
export function CheckoutMap({ order, payment, others }: { order: string; payment: string; others: number }) {
  const all = new Map(useAllViews());
  const views = new Map(
    [order, payment].flatMap((k) => {
      const v = all.get(k);
      return v ? [[k, v] as const] : [];
    }),
  );
  const partOf = (address: string) =>
    views.has(address) ? partId(address) : address === "external" ? WORKER : address === PROVIDER ? PROVIDER : undefined;
  const journalWires = wiresFromJournals(views, partOf);
  const wires = [
    ...journalWires,
    ...(views.has(payment) ? [{ source: partId(payment), target: PROVIDER, events: ["charge card", "refund"] }] : []),
  ];
  const parts: SystemPart[] = [
    ...(journalWires.some((w) => w.source === WORKER) ? [{ id: WORKER, title: WORKER, subtitle: objectPurpose(WORKER) ?? "" }] : []),
    ...[...views].map(([key, v]) => ({
      id: partId(key),
      title: key,
      subtitle: objectPurpose(key) ?? "",
      definition: v.definitions[v.machineId],
      // Your other orders wait behind this one: pick one under Orders.
      ...(key === order && others > 0 ? { stack: { count: others, text: `+${others} other order${others === 1 ? "" : "s"} · pick one under Orders` } } : {}),
    })),
    ...(views.has(payment) ? [{ id: PROVIDER, title: "Payment provider", subtitle: objectPurpose(PROVIDER) ?? "" }] : []),
  ];

  const owner = useDockOwner(addressOf, order);
  const point = useInspected();
  const state = useObjectState(owner, point);

  return (
    <Canvas
      parts={parts}
      wires={wires}
      partOf={partOf}
      services={SERVICES}
      ready={views.size === 2}
      direction="RIGHT"
      statesAt={(at) =>
        [...views].map(([key, v]) => {
          const { root } = stateAt(key, v, at);
          return { part: partId(key), value: root.value, done: root.status === "done" };
        })
      }
      dock={
        <Dock
          sections={[
            {
              label: (
                <>
                  <Text size="sm" bold>
                    State
                  </Text>
                  <ObjectLabel address={owner} className="min-w-0 text-sm text-kumo-subtle" />
                </>
              ),
              actions: !state.missing && (
                <Badge variant="orange">
                  <span className="truncate font-mono text-[0.9em]">{formatValue(state.value)}</span>
                </Badge>
              ),
              body: <StateBody state={state} />,
            },
          ]}
        />
      }
    />
  );
}

import { useEffect, useMemo, useRef, useState } from "react";
import type { JournalEntry, MachineView } from "durable-machines/protocol";
import {
  activeIds,
  definitionOf,
  eventLabel,
  formatValue,
  invokedBy,
  invokeReplying,
  layoutSystem,
  type Chart,
  type ChartEdge,
  type ChartNode,
  type SystemPart,
  type SystemWire,
} from "./graph";
import { ChartSvg, type Box } from "./Statechart";
import { useAllViews, useClock, useViewsVersion, type Point } from "./store";
import { entryAt } from "./timeline";
import { OPEN_AT, ZoomFrame } from "./ZoomFrame";

const HOT_MS = 2500;

/** The map part an object address belongs to ("Account/alice" → "account"), or undefined if the map doesn't draw it. */
export type PartOf = (address: string) => string | undefined;
/** The part whose statechart an entry moves: usually its object's part; a child actor can have its own box. */
export type ActorPart = (owner: string, entry: JournalEntry) => string | undefined;
/** One part's state at a point: its machine's value, and whether it reached a final state. */
export type PartState = { part: string; value: unknown; done?: boolean };
/**
 * The parts an invoked actor stands for, by its `src`: `{ chargeCard: { part: "provider", label: "charge card" } }`.
 * Its call and its reply light the wire from the invoking machine's part to `part` labelled `label`,
 * and an event that makes or answers the call frames that wire.
 */
export type Services = Readonly<Record<string, { part: string; label: string }>>;
/** What the map shows for an event: the ids to zoom to, and the machine drawn open, if any. */
export type Focus = { ids: string[]; open?: string };

/** The services a transition called (by entering a state that invokes one) and the one whose reply it is. */
function servicesOf(entry: JournalEntry, definition: unknown, services: Services | undefined) {
  if (!services || entry.kind !== "transition") return { called: [], replied: undefined };
  const replying = invokeReplying(entry.event, definition);
  return {
    called: invokedBy(definition, entry.from, entry.to).flatMap((src) => services[src] ?? []),
    replied: replying ? services[replying] : undefined,
  };
}

/** Every hop the journals and outboxes show between two drawn parts, one wire per direction. */
export function wiresFromJournals(views: ReadonlyMap<string, MachineView>, partOf: PartOf): SystemWire[] {
  const wires = new Map<string, Set<string>>();
  const add = (from: string | undefined, to: string | undefined, type: string) => {
    if (!from || !to || from === to) return;
    const k = `${from}→${to}`;
    wires.set(k, (wires.get(k) ?? new Set()).add(type));
  };
  for (const [owner, v] of views) {
    for (const e of v.journal) {
      if (e.event.type.startsWith("xstate.")) continue;
      if (e.kind === "sent" && e.target) add(partOf(owner), partOf(e.target), e.event.type);
      if (e.kind === "transition" && e.actor === v.machineId) add(partOf(e.source), partOf(owner), e.event.type);
    }
    for (const o of v.outbox) add(partOf(owner), partOf(o.to), o.event.type);
  }
  return [...wires].map(([k, types]) => {
    const [source = "", target = ""] = k.split("→");
    return { source, target, events: [...types].sort() };
  });
}

/**
 * What the map shows for one event. A message between objects: both machines whole, shut,
 * and the wire between them. A transition: its machine open and whole, zoomed in no further
 * than it fits, with the label of each wire it used: the one its event came in on, the
 * service it called or heard back from, and the message it sent next.
 */
export function focusOf(
  views: ReadonlyMap<string, MachineView>,
  at: Point,
  partOf: PartOf,
  actorPart?: ActorPart,
  services?: Services,
): Focus | undefined {
  const view = views.get(at.owner);
  const e = entryAt(view, at);
  if (!e) return undefined;
  const own = partOf(at.owner);
  if (e.kind === "sent") {
    const to = e.target && partOf(e.target);
    return own && to && own !== to ? { ids: [`whole:${own}`, `whole:${to}`, `wire:${own}→${to}`] } : undefined;
  }
  const prefix = actorPart ? actorPart(at.owner, e) : own;
  if (!prefix) return undefined;
  if (e.kind !== "transition") return { ids: [prefix] };
  const { called, replied } = servicesOf(e, definitionOf(view, e.actor), services);
  // The wire it came in on: the object whose `sent` entry has the same message id.
  const sender = replied ? undefined : partOf(senderOf(views, e) ?? e.source);
  const sent = sentBy(view, e);
  const receivers = [...called.map((c) => c.part), replied?.part, ...sent.map((x) => x.target && partOf(x.target))];
  const wires = [
    ...(sender && sender !== prefix && sender !== own ? [`wire:${sender}→${prefix}`, `wire:${sender}→${own}`] : []),
    ...receivers.flatMap((r) => (r && r !== prefix && r !== own ? [`wire:${prefix}→${r}`, `wire:${own}→${r}`] : [])),
  ];
  return { ids: [`whole:${prefix}`, ...new Set(wires)], open: prefix };
}

/** The object that sent the message `entry` handled, found by message id. */
function senderOf(views: ReadonlyMap<string, MachineView>, entry: JournalEntry) {
  if (!entry.messageId) return undefined;
  for (const [owner, v] of views) if (v.journal.some((x) => x.kind === "sent" && x.messageId === entry.messageId)) return owner;
  return undefined;
}

/**
 * The messages a transition queued: the `sent` entries whose `cause` is its seq. Journals from
 * before `cause` existed have only order to go on: the `sent` entry right after it.
 */
function sentBy(view: MachineView | undefined, entry: JournalEntry): JournalEntry[] {
  const journal = view?.journal ?? [];
  const caused = journal.filter((x) => x.kind === "sent" && x.cause === entry.seq);
  if (caused.length || journal.some((x) => x.cause !== undefined)) return caused;
  const next = journal.find((x) => x.seq === entry.seq + 1 && x.kind === "sent");
  return next ? [next] : [];
}

const pointKey = (point: Point | undefined) => (point ? `${point.owner}#${point.seq}` : "live");

const partKey = (p: SystemPart): string => `${p.id}${p.definition ? "" : "!"}${p.children?.length ? `(${p.children.map(partKey).join("+")})` : ""}`;

/**
 * Every machine in one picture: each Durable Object is a box with its own
 * statechart, and blue wires are the messages the outbox sends between
 * objects. The app says what to draw (`parts`, `wires`) and how objects map to
 * parts; nothing here knows the domain.
 *
 * Like a map, each machine keeps its shape, scaled into its box. Shut, a box shows its
 * object's address and state, large; open, its states. `open` names the one machine drawn
 * open (the one you clicked, or the one an event changed). Zoom in yourself and any machine
 * opens once its states are big enough to read, the way a map shows roads zoomed in.
 *
 * `point` draws the system as it was right after that journal entry, lighting
 * only what that entry did. The canvas moves to a new point first, then draws it.
 * `zoomTo` zooms to parts, states ("part/state"), wires ("wire:a→b"), labels
 * ("edge:part|event") or a whole machine, however far that zooms out ("whole:part").
 */
export function SystemMap({
  parts,
  wires,
  partOf,
  actorPart,
  statesAt,
  extraHot,
  ready = true,
  direction = "DOWN",
  emptyText = "No machine has run yet.",
  point: goalPoint,
  zoomTo,
  open,
  services,
  onSelect,
  onBackground,
}: {
  parts: SystemPart[];
  wires: SystemWire[];
  partOf: PartOf;
  actorPart?: ActorPart;
  /** Each part's state as of a point, or live. */
  statesAt: (point: Point | undefined) => PartState[];
  /** Wires an entry lights besides its own hop, as "from→to|label". */
  extraHot?: (owner: string, entry: JournalEntry) => string[];
  /** False until the views the parts need have arrived. */
  ready?: boolean;
  direction?: "RIGHT" | "DOWN";
  emptyText?: string;
  point?: Point;
  zoomTo?: string[];
  /** The part drawn open, with its states. The rest are shut until you zoom in on them. */
  open?: string;
  /** The parts invoked actors stand for, by `src`. */
  services?: Services;
  /** Clicked a state or a part: its node id. */
  onSelect?: (nodeId: string) => void;
  onBackground?: () => void;
}) {
  const views = new Map(useAllViews());
  const version = useViewsVersion();
  const clock = useClock();
  const goalKey = pointKey(goalPoint);
  const [drawn, setDrawn] = useState({ key: goalKey, point: goalPoint });
  const point = drawn.key === goalKey ? goalPoint : drawn.point;
  const settle = useRef(() => {});
  settle.current = () => setDrawn((d) => (d.key === goalKey ? d : { key: goalKey, point: goalPoint }));
  const [chart, setChart] = useState<Chart>();
  const [now, setNow] = useState(Date.now());

  const key = `${direction}|${parts.map(partKey).join(",")}|${wires.map((w) => `${w.source}>${w.target}:${w.events.join("+")}`).join(",")}`;
  useEffect(() => {
    if (!ready) return;
    if (!parts.length) return setChart({ width: 0, height: 0, nodes: [], edges: [] });
    let live = true;
    layoutSystem(key, parts, wires, direction)
      .then((laid) => live && setChart(laid))
      // Keep the last layout; the next change lays it out again.
      .catch((error: unknown) => console.warn("System layout failed", error));
    return () => {
      live = false;
    };
    // Definitions never change after connect; the key covers the topology.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, ready]);

  const entries = useMemo(() => {
    const all: Array<{ owner: string; entry: JournalEntry }> = [];
    for (const [k, v] of views) for (const entry of v.journal) all.push({ owner: k, entry });
    return all;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [version]);
  const latest = Math.max(0, ...entries.map((e) => e.entry.at));

  useEffect(() => {
    if (point || Date.now() - latest > HOT_MS) return;
    const timer = setInterval(() => setNow(Date.now()), 400);
    const stop = setTimeout(() => clearInterval(timer), HOT_MS + 500);
    return () => {
      clearInterval(timer);
      clearTimeout(stop);
    };
  }, [latest, point]);

  if (!ready || !chart) return <div className="h-full min-h-60 animate-pulse rounded-lg bg-kumo-elevated" />;
  if (!chart.nodes.length) return <div className="grid h-full min-h-60 place-items-center text-sm text-kumo-subtle">{emptyText}</div>;

  const inner = actorPart ?? ((owner: string) => partOf(owner));
  const pointEntry = point ? entryAt(views.get(point.owner), point) : undefined;

  const activeIn = (states: PartState[]) => {
    const ids = new Set<string>();
    for (const s of states) for (const id of activeIds(s.value)) ids.add(`${s.part}/${id}`);
    return ids;
  };
  const states = statesAt(point);
  const active = activeIn(states);
  const done = new Set(states.filter((s) => s.done).map((s) => s.part));
  const goalActive = drawn.key === goalKey ? active : activeIn(statesAt(goalPoint));

  // What happened: at a point, only that entry; live, the last few seconds.
  const recent = point ? (pointEntry ? [{ owner: point.owner, entry: pointEntry }] : []) : entries.filter((e) => now - e.entry.at < HOT_MS);
  const hotInner = new Set<string>();
  const hotWire = new Set<string>();
  const litParts = new Set<string>();
  for (const { owner, entry } of recent) {
    const own = partOf(owner);
    if (!own) continue;
    if (entry.kind === "transition") {
      const machine = inner(owner, entry);
      const definition = definitionOf(views.get(owner), entry.actor);
      if (machine) {
        litParts.add(machine);
        hotInner.add(`${machine}|${eventLabel(entry.event, definition)}`);
        const { called, replied } = servicesOf(entry, definition, services);
        for (const s of [...called, ...(replied ? [replied] : [])]) hotWire.add(`${machine}→${s.part}|${s.label}`).add(`${own}→${s.part}|${s.label}`);
      }
      // The wire its message came in on, matched by message id.
      const from = partOf(senderOf(views, entry) ?? entry.source);
      if (from && from !== own) hotWire.add(`${from}→${own}|${entry.event.type}`);
    }
    if (entry.kind === "sent" && entry.target) {
      const to = partOf(entry.target);
      if (to) hotWire.add(`${own}→${to}|${entry.event.type}`);
    }
    for (const k of extraHot?.(owner, entry) ?? []) hotWire.add(k);
  }
  // Live only. Messages on their way move along their wire; hops parked by the paused clock wait, still.
  const inFlight = new Map<string, "moving" | "waiting">();
  if (!point) {
    const mark = (k: string, state: "moving" | "waiting") => inFlight.get(k) !== "moving" && inFlight.set(k, state);
    const parkedTokens = new Set(clock.parked.map((p) => p.token));
    for (const [owner, v] of views) {
      const from = partOf(owner);
      for (const item of v.outbox) {
        const to = partOf(item.to);
        if (from && to) mark(`${from}→${to}|${item.event.type}`, parkedTokens.has(item.id) ? "waiting" : "moving");
      }
    }
    for (const item of clock.parked) {
      const from = partOf(item.owner);
      const to = partOf(item.to);
      if (from && to && !item.token.startsWith("msg:")) mark(`${from}→${to}|${item.eventType}`, "waiting");
    }
  }
  const partFor = (id: string) => (id.startsWith("part:") ? id.slice(5) : id.slice(0, id.indexOf("/")));
  const wireKey = (edge: ChartEdge, text: string) => `${partFor(edge.source)}→${partFor(edge.target)}|${text}`;
  // A choice state is passed through within one event (requested → review),
  // so it's never active: light the event's edge into it and the branch it took.
  const choices = new Set(chart.nodes.filter((n) => n.kind === "choice").map((n) => n.id));
  const via = new Set(
    chart.edges
      .filter(
        (e) =>
          !e.wire &&
          choices.has(e.target) &&
          e.labels.some((t) => hotInner.has(`${partFor(e.source)}|${t}`)) &&
          chart.edges.some((o) => o.source === e.target && active.has(o.target)),
      )
      .map((e) => e.target),
  );
  const hot = (edge: ChartEdge, text: string) =>
    edge.wire
      ? hotWire.has(wireKey(edge, text))
      : text
        ? hotInner.has(`${partFor(edge.source)}|${text}`) && (active.has(edge.target) || via.has(edge.target))
        : via.has(edge.source) && active.has(edge.target);
  const pending = (edge: ChartEdge, text: string) => (edge.wire && inFlight.get(wireKey(edge, text))) || false;

  const boxes = (zoomTo ?? []).flatMap((id): Box[] => {
    if (id.startsWith("whole:")) return chart.nodes.filter((n) => n.id === `part:${id.slice(6)}`);
    if (id.startsWith("wire:")) {
      const [from, to] = id.slice(5).split("→");
      return chart.edges.filter((e) => e.wire && partFor(e.source) === from && partFor(e.target) === to).flatMap((e) => e.labelBoxes);
    }
    if (id.startsWith("edge:")) {
      const [owner = "", type = ""] = id.slice(5).split("|");
      return chart.edges
        .filter((e) => !e.wire && partFor(e.source) === owner && e.labels.includes(type) && goalActive.has(e.target))
        .flatMap((e) => e.labelBoxes.filter((b) => b.text === type));
    }
    return chart.nodes.filter((n) => n.id === (id.includes("/") ? id : `part:${id}`));
  });
  const frameOf = new Map((chart.frames ?? []).map((f) => [f.part, f]));
  const isOpen = (partId: string, scale: number, manual: boolean) => {
    const f = frameOf.get(partId);
    return !f || partId === open || (manual && f.k * scale >= OPEN_AT);
  };
  const partsById = new Map<string, SystemPart>();
  const index = (list: SystemPart[]) => list.forEach((p) => (partsById.set(p.id, p), index(p.children ?? [])));
  index(parts);
  // At an event, a shut box says what that event did to it.
  const stateText = (partId: string) => {
    if (point && pointEntry?.kind === "transition" && inner(point.owner, pointEntry) === partId) {
      const before = formatValue(pointEntry.from);
      const after = formatValue(pointEntry.to);
      if (before && before !== after) return `${before} → ${after}`;
    }
    const value = states.find((s) => s.part === partId)?.value;
    if (value === undefined) return point ? "not created yet" : "";
    return formatValue(value);
  };
  const drawnAt = (scale: number, manual: boolean): Chart => ({
    ...chart,
    nodes: chart.nodes.map((n): ChartNode => {
      if (n.kind !== "machine" || !n.id.startsWith("part:")) return n;
      const id = partFor(n.id);
      const part = partsById.get(id);
      if (!frameOf.has(id) || !part) return n;
      const stack = part.stack?.count ? { more: part.stack.count, moreText: part.stack.text, stacked: Math.min(2, part.stack.count) } : {};
      return { ...n, lod: { open: isOpen(id, scale, manual), address: part.address ?? part.title, state: stateText(id), lit: litParts.has(id), ...stack } };
    }),
  });
  // Showing an open machine zooms in far enough to read its states, not further.
  const inPart = (id: string) => (id.startsWith("whole:") ? id.slice(6) : id.includes("/") ? id.slice(0, id.indexOf("/")) : id);
  const magnify = open && zoomTo?.some((id) => inPart(id) === open) ? 1 / (frameOf.get(open)?.k ?? 1) : 1;
  const target = boxes.length
    ? (() => {
        const x = Math.min(...boxes.map((b) => b.x));
        const y = Math.min(...boxes.map((b) => b.y));
        return { x, y, width: Math.max(...boxes.map((b) => b.x + b.width)) - x, height: Math.max(...boxes.map((b) => b.y + b.height)) - y };
      })()
    : undefined;

  return (
    <ZoomFrame
      chart={chart}
      target={target}
      whole={zoomTo?.some((id) => id.startsWith("whole:")) ?? false}
      magnify={magnify}
      focusKey={`${key}|${zoomTo?.join(",") ?? ""}`}
      settleKey={goalKey}
      onSettle={() => settle.current()}
      onBackground={onBackground}
    >
      {(view, scale, manual) => (
        <ChartSvg
          chart={drawnAt(scale, manual)}
          openFrame={(part) => isOpen(part, scale, manual)}
          label="System statechart"
          active={active}
          done={(id) => done.has(partFor(id))}
          hot={hot}
          pending={pending}
          pulse={point ? `${point.owner}#${point.seq}` : latest}
          view={view}
          onNodeClick={onSelect && ((n) => onSelect(n.id))}
        />
      )}
    </ZoomFrame>
  );
}

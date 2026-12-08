import { conditionsOf } from "durable-machines/graph";
import type { MachineView } from "durable-machines/protocol";
import { objectLabelText } from "./ui";
import ELK, { type ElkExtendedEdge, type ElkNode } from "elkjs/lib/elk.bundled.js";

// Turns XState v6 JSON definitions (machineToJSON) into laid-out statecharts.
// ELK (Eclipse Layout Kernel) only does the layout; it knows nothing about XState.
// Function transitions are serialized as `@code`; their literal targets become
// dashed "guarded" edges. `durable-machines/graph` rejects computed targets,
// so every edge is visible; the journal comparison is only a safety net.

type Json = Record<string, unknown>;

export type ChartNode = {
  id: string;
  key: string;
  /**
   * A machine part's level of detail: open shows its states; shut shows only its object's
   * address and state, large. `lit` while it changes.
   */
  lod?: {
    open: boolean;
    address: string;
    state: string;
    lit: boolean;
    /** How many objects are stacked behind this one, and what the stack says about them. */
    more?: number;
    moreText?: string;
    /** How many cards to draw behind it (0–2). */
    stacked?: number;
  };
  /** The part whose frame draws this node: listed for zooming, drawn by the frame. */
  frame?: string;
  /** A part with nested parts: the height of its header and own machine, which its shut box covers. */
  ownHeight?: number;
  x: number;
  y: number;
  width: number;
  height: number;
  kind: "atomic" | "compound" | "final" | "choice" | "any" | "machine" | "external";
  /** A region of a parallel state. */
  region: boolean;
  initial: boolean;
  description?: string;
  invoke?: string;
  timeout?: string;
  subtitle?: string;
  depth: number;
};

export type ChartEdge = {
  id: string;
  source: string;
  target: string;
  labels: string[];
  guarded: boolean;
  /** The conditions in the transition code that lead here, as written ("hasItems(context)"), or "else". */
  conditions: string[];
  /** The same, by the event label they guard ("" for a choice). */
  conditionsFor: Record<string, string[]>;
  /** A message between Durable Objects, not a transition. */
  wire: boolean;
  /** The part whose frame draws this edge. */
  frame?: string;
  points: Array<{ x: number; y: number }>;
  /** One box per event label, with the condition that guards it on a second line. A choice's edge has one box with no event. */
  labelBoxes: Array<{
    text: string;
    x: number;
    y: number;
    width: number;
    height: number;
    /** The conditions in full ("a" or "else"), when this box shows one. */
    condition?: string;
    /** What the box says after the event: `if …`, `else`. */
    conditionText?: string;
  }>;
};

export type Chart = {
  width: number;
  height: number;
  nodes: ChartNode[];
  edges: ChartEdge[];
  /** Machines drawn inside their part's box, scaled down to fit it. See `Frame`. */
  frames?: Frame[];
};

/**
 * One machine's own chart, in its own coordinates, drawn inside its part's box at `x`, `y`
 * and scaled by `k`, so a big machine keeps its shape in a small box. Zoom in and its
 * states grow to readable size. The chart's `nodes` and `edges` also list its states,
 * scaled into place and marked with `frame`, to zoom to.
 */
export type Frame = { part: string; x: number; y: number; k: number; chart: Chart };

const elk = new ELK();
const cache = new Map<string, Promise<Chart>>();

const isRecord = (v: unknown): v is Json => typeof v === "object" && v !== null;
const isCode = (v: unknown): v is { "@code": string } => isRecord(v) && "@code" in v;

/** Literal targets in a transition: `{ target }` objects, or `target: "x"` inside `@code`. */
function targetsOf(transition: unknown): { targets: string[]; guarded: boolean } {
  if (!transition) return { targets: [], guarded: false };
  if (isCode(transition)) {
    const found = [...transition["@code"].matchAll(/target:\s*["'`]([^"'`]+)["'`]/g)].map((m) => m[1]!);
    return { targets: [...new Set(found)], guarded: true };
  }
  if (Array.isArray(transition)) {
    return transition
      .map(targetsOf)
      .reduce((a, b) => ({ targets: [...a.targets, ...b.targets], guarded: a.guarded || b.guarded }), { targets: [], guarded: false });
  }
  const target = (transition as Json).target;
  if (typeof target === "string") return { targets: [target], guarded: false };
  if (Array.isArray(target)) return { targets: target.filter((t): t is string => typeof t === "string"), guarded: false };
  return { targets: [], guarded: false };
}

/**
 * The choice state an event passed through, if it took one: `transfer.start` creates a
 * transfer in `requested`, which picks `review` in the same step, so the journal never
 * records `requested`. Read from the definition: the event's target from the state it left.
 */
export function choiceVia(definition: unknown, from: unknown, eventType: string) {
  // The deepest state handling the event wins, as XState picks it.
  for (const path of ["", ...activeIds(from)].toReversed()) {
    const on = stateConfig(definition, path)?.on;
    const transition = isRecord(on) ? on[eventType] : undefined;
    if (!transition) continue;
    return targetsOf(transition)
      .targets.map((t) => resolve(path, t))
      .find((t) => stateConfig(definition, t)?.type === "choice");
  }
  return undefined;
}

/** The state config at a path ("ready.idle") in a machine definition. */
function stateConfig(definition: unknown, path: string) {
  return path
    .split(".")
    .filter(Boolean)
    .reduce<Json | undefined>((c, k) => (c && isRecord(c.states) && isRecord(c.states[k]) ? c.states[k] : undefined), isRecord(definition) ? definition : undefined);
}

/** What a transition started invoking: the `src` of each state it entered that invokes one. */
export function invokedBy(definition: unknown, from: unknown, to: unknown): string[] {
  const before = new Set(activeIds(from));
  return activeIds(to)
    .filter((id) => !before.has(id))
    .flatMap((id) => [stateConfig(definition, id)?.invoke].flat().flatMap((i) => (isRecord(i) && i.src ? [String(i.src)] : [])));
}

/** The invoked actor whose done or error event this is ("done: chargeCard" → "chargeCard"). */
export function invokeReplying(event: { type: string; actorId?: unknown }, definition: unknown): string | undefined {
  const label = eventLabel(event, definition);
  return label === event.type ? undefined : label.slice(label.indexOf(": ") + 2);
}

function resolve(source: string, target: string): string {
  if (target.startsWith(".")) return source === "" ? target.slice(1) : `${source}${target}`;
  const parent = source.includes(".") ? source.slice(0, source.lastIndexOf(".")) : "";
  return parent ? `${parent}.${target}` : target;
}

const textWidth = (text: string, size = 7) => Math.ceil(text.length * size);

/** An edge's label boxes: each event with its own conditions, or a choice's conditions alone. */
const labelsOf = (e: Pick<ChartEdge, "labels" | "conditionsFor">) => {
  const box = (text: string) => {
    const conditions = e.conditionsFor[text];
    return conditions?.length ? { text, condition: conditions.join(" or "), conditionText: conditions.map(conditionLabel).join(" or ") } : { text };
  };
  return [...e.labels, ...(e.conditionsFor[""] ? [""] : [])].map(box);
};

/**
 * A condition as an edge label: `if …`, or `else`. A named check on the context reads as its
 * name (`isSaturated(context)` → `isSaturated`), and long ones are cut; the full text is in the box's title.
 */
const conditionLabel = (condition: string) => {
  if (condition === "else") return "else";
  const text = `if ${condition.replace(/\b([A-Za-z_$][\w$]*)\(context\)/g, "$1")}`;
  return text.length > 36 ? `${text.slice(0, 35)}…` : text;
};

function duration(ms: unknown) {
  const n = typeof ms === "string" && /^\d+$/.test(ms) ? Number(ms) : ms;
  if (typeof n !== "number") return typeof n === "string" ? n : undefined;
  return n >= 60_000 ? `${n / 60_000}m` : `${n / 1000}s`;
}

type Meta = Omit<ChartNode, "x" | "y" | "width" | "height">;
type RawEdge = { id: string; source: string; target: string; label: string; guarded: boolean; conditions: string[]; wire: boolean; hidden?: boolean };
type Raw = { nodes: Map<string, Meta>; edges: RawEdge[]; next: number };

const newRaw = (): Raw => ({ nodes: new Map(), edges: [], next: 0 });

/**
 * Walk one machine definition. Ids are `${prefix}${statePath}`, so several
 * machines can share one graph. Returns the ELK nodes for the root's states.
 */
function walk(definition: Json, prefix: string, raw: Raw, depth0 = 0): ElkNode[] {
  const any = `${prefix}__any`;
  const addEdges = (source: string, label: string, transition: unknown) => {
    for (const item of [transition].flat()) {
      const { targets, guarded } = targetsOf(item);
      const conditions = isCode(item) ? conditionsOf(item["@code"]) : undefined;
      for (const t of targets) {
        raw.edges.push({
          id: `e${raw.next++}`,
          source: source === "" ? any : prefix + source,
          target: prefix + resolve(source, t),
          label,
          guarded,
          // A dev server's module runner names imports `__vite_ssr_import_0__.X`: read them as `X`.
          conditions: (conditions?.get(t) ?? []).map((c) => c.replace(/\b__vite_ssr_import_\d+__\./g, "")),
          wire: false,
        });
      }
    }
  };

  const build = (key: string, path: string, config: Json, depth: number, initial: boolean, region: boolean): ElkNode => {
    const states = (config.states ?? {}) as Record<string, Json>;
    const childKeys = Object.keys(states);
    const initialKey = typeof config.initial === "string" ? config.initial : (config.initial as Json | undefined)?.target;
    const type = config.type as string | undefined;
    const invoke = config.invoke as Json | Json[] | undefined;
    const invokeSrc = invoke
      ? [invoke]
          .flat()
          .map((i) => String(i.src))
          .join(", ")
      : undefined;
    const kind: ChartNode["kind"] = type === "final" ? "final" : type === "choice" ? "choice" : childKeys.length ? "compound" : "atomic";

    for (const [event, transition] of Object.entries((config.on ?? {}) as Json)) addEdges(path, event, transition);
    for (const [delay, transition] of Object.entries((config.after ?? {}) as Json)) addEdges(path, `after ${duration(delay)}`, transition);
    if (config.always) addEdges(path, "always", config.always);
    if (config.onDone) addEdges(path, "done", config.onDone);
    if (config.onTimeout) addEdges(path, `timeout ${duration(config.timeout) ?? ""}`.trim(), config.onTimeout);
    if (config.choice) addEdges(path, "", config.choice);
    for (const inv of invoke ? [invoke].flat() : []) {
      if (inv.onDone) addEdges(path, `done: ${inv.src}`, inv.onDone);
      if (inv.onError) addEdges(path, `error: ${inv.src}`, inv.onError);
    }

    const extra = [invokeSrc && `invoke ${invokeSrc}`, config.timeout !== undefined && `timeout ${duration(config.timeout)}`].filter(Boolean) as string[];
    const width = Math.max(96, textWidth(key, 8) + 28, ...extra.map((e) => textWidth(e, 6) + 24));
    const parallel = type === "parallel";
    const children = childKeys.map((k) => build(k, path ? `${path}.${k}` : k, states[k]!, depth + 1, !parallel && k === initialKey, parallel));
    // Stack parallel regions instead of placing them side by side: a layout-only edge between neighbours.
    if (parallel) {
      for (let i = 1; i < children.length; i++) {
        raw.edges.push({
          id: `h${raw.next++}`,
          source: children[i - 1]!.id,
          target: children[i]!.id,
          label: "",
          guarded: false,
          conditions: [],
          wire: false,
          hidden: true,
        });
      }
    }
    // ELK crashes on keys that are present but undefined, so omit them.
    const size = children.length
      ? { layoutOptions: { "elk.padding": `[top=${30 + extra.length * 13},left=14,bottom=14,right=14]` } }
      : { width: kind === "choice" ? Math.max(84, textWidth(key, 7) + 24) : width, height: 34 + extra.length * 13 };
    const id = prefix + path;
    if (path) {
      raw.nodes.set(id, {
        id,
        key,
        kind,
        region,
        initial,
        description: config.description as string | undefined,
        invoke: invokeSrc,
        timeout: config.timeout !== undefined ? duration(config.timeout) : undefined,
        depth,
      });
    }
    return { id, ...size, children };
  };

  const root = build(String(definition.id), "", definition, depth0, false, false);
  const children = root.children ?? [];
  if (raw.edges.some((e) => e.source === any)) {
    raw.nodes.set(any, { id: any, key: "any state", kind: "any", region: false, initial: false, depth: depth0 + 1 });
    children.unshift({ id: any, width: 108, height: 34 });
  }
  return children;
}

const LAYOUT = {
  "elk.algorithm": "layered",
  "elk.hierarchyHandling": "INCLUDE_CHILDREN",
  "elk.layered.spacing.nodeNodeBetweenLayers": "56",
  "elk.spacing.nodeNode": "22",
  "elk.spacing.edgeLabel": "4",
  "elk.layered.spacing.edgeNodeBetweenLayers": "18",
  "elk.edgeRouting": "ORTHOGONAL",
  "elk.layered.considerModelOrder.strategy": "NODES_AND_EDGES",
  "elk.layered.cycleBreaking.strategy": "MODEL_ORDER",
  "elk.padding": "[top=8,left=8,bottom=8,right=8]",
};

async function run(raw: Raw, children: ElkNode[], direction: "RIGHT" | "DOWN"): Promise<Chart> {
  const known = new Set(raw.nodes.keys());
  // One edge per source → target pair, carrying every event that takes it.
  const merged = new Map<string, Omit<ChartEdge, "points" | "labelBoxes"> & { hidden?: boolean }>();
  for (const e of raw.edges) {
    if (!known.has(e.source) || !known.has(e.target)) continue;
    const key = `${e.source}→${e.target}`;
    const existing = merged.get(key);
    if (existing) {
      if (e.label && !existing.labels.includes(e.label)) existing.labels.push(e.label);
      for (const c of e.conditions) {
        if (!existing.conditions.includes(c)) existing.conditions.push(c);
        const list = (existing.conditionsFor[e.label] ??= []);
        if (!list.includes(c)) list.push(c);
      }
      existing.guarded ||= e.guarded;
    } else {
      merged.set(key, {
        id: e.id,
        source: e.source,
        target: e.target,
        labels: e.label ? [e.label] : [],
        guarded: e.guarded,
        conditions: [...e.conditions],
        conditionsFor: e.conditions.length ? { [e.label]: [...e.conditions] } : {},
        wire: e.wire,
        hidden: e.hidden,
      });
    }
  }
  const edges = [...merged.values()];
  const graph: ElkNode = {
    id: "__root",
    layoutOptions: { ...LAYOUT, "elk.direction": direction },
    children,
    edges: edges.map((e): ElkExtendedEdge => ({
      id: e.id,
      sources: [e.source],
      targets: [e.target],
      // ELK leaves a label with no text unplaced, so a choice's branch passes its condition.
      labels: labelsOf(e).map(({ text, conditionText = "" }) => ({
        text: text || conditionText,
        width: Math.max(textWidth(text, 6.2), textWidth(conditionText, 6.2)) + 10,
        height: text && conditionText ? 30 : 16,
      })),
    })),
  };
  const out = await elk.layout(graph);

  const abs = new Map<string, { x: number; y: number }>([["__root", { x: 0, y: 0 }]]);
  const nodes: ChartNode[] = [];
  const visit = (node: ElkNode, ox: number, oy: number) => {
    for (const child of node.children ?? []) {
      const x = ox + (child.x ?? 0);
      const y = oy + (child.y ?? 0);
      abs.set(child.id, { x, y });
      const meta = raw.nodes.get(child.id);
      if (meta) nodes.push({ ...meta, x, y, width: child.width ?? 0, height: child.height ?? 0 });
      visit(child, x, y);
    }
  };
  visit(out, 0, 0);

  const hidden = new Set(edges.filter((e) => e.hidden).map((e) => e.id));
  const chartEdges: ChartEdge[] = (out.edges ?? [])
    .filter((edge) => !hidden.has(edge.id))
    .map((edge) => {
      const meta = edges.find((e) => e.id === edge.id)!;
      // ELK reports which node an edge was laid out in, outside its declared type.
      const container = "container" in edge && typeof edge.container === "string" ? edge.container : "__root";
      const o = abs.get(container) ?? { x: 0, y: 0 };
      const points = (edge.sections ?? []).flatMap((s) => [s.startPoint, ...(s.bendPoints ?? []), s.endPoint]).map((p) => ({ x: p.x + o.x, y: p.y + o.y }));
      return {
        ...meta,
        points,
        labelBoxes: (edge.labels ?? []).map((l, i) => ({
          text: l.text ?? "",
          ...labelsOf(meta)[i],
          x: (l.x ?? 0) + o.x,
          y: (l.y ?? 0) + o.y,
          width: l.width ?? 0,
          height: l.height ?? 0,
        })),
      };
    });
  return { width: out.width ?? 0, height: out.height ?? 0, nodes, edges: chartEdges };
}

/** Lay out one machine. */
export function layout(key: string, definition: unknown, direction: "RIGHT" | "DOWN" = "RIGHT"): Promise<Chart> {
  const cacheKey = `${key}:${direction}`;
  const cached = cache.get(cacheKey);
  if (cached) return cached;
  const raw = newRaw();
  const promise = run(raw, walk(definition as Json, "", raw), direction);
  cache.set(cacheKey, promise);
  // A failed layout isn't kept, so the next render tries again.
  promise.catch(() => cache.delete(cacheKey));
  return promise;
}

export type SystemPart = {
  /** Unique id; state ids inside become `${id}/${statePath}`. */
  id: string;
  title: string;
  subtitle: string;
  /** A machine definition, or nothing for a plain box (a Worker, a payment provider). */
  definition?: unknown;
  direction?: "RIGHT" | "DOWN";
  /** Nested parts, e.g. a child machine an object spawns. */
  children?: SystemPart[];
  /** The object it draws, shown large while its machine is shut. Defaults to `title`. */
  address?: string;
  /** Objects stacked behind this one, such as your other orders: how many, and what the stack says. */
  stack?: { count: number; text: string };
};

export type SystemWire = { source: string; target: string; events: string[] };

/** Move a chart by `dx`, `dy` after scaling it by `k`. Frames move with it. */
const shift = (chart: Pick<Chart, "nodes" | "edges" | "frames">, dx: number, dy: number, depth = 0, k = 1) => ({
  nodes: chart.nodes.map((n) => ({
    ...n,
    x: n.x * k + dx,
    y: n.y * k + dy,
    width: n.width * k,
    height: n.height * k,
    ...(n.ownHeight !== undefined && { ownHeight: n.ownHeight * k }),
    depth: n.depth + depth,
  })),
  edges: chart.edges.map((e) => ({
    ...e,
    points: e.points.map((p) => ({ x: p.x * k + dx, y: p.y * k + dy })),
    labelBoxes: e.labelBoxes.map((b) => ({ ...b, x: b.x * k + dx, y: b.y * k + dy, width: b.width * k, height: b.height * k })),
  })),
  frames: (chart.frames ?? []).map((f) => ({ ...f, x: f.x * k + dx, y: f.y * k + dy, k: f.k * k })),
});

/** How wide a machine is drawn in its box, at most: wider ones are scaled down to fit. */
const FRAME_WIDTH = 420;

/** One Durable Object box: its machine's chart, then any nested child machines below it. */
async function box(part: SystemPart, depth: number): Promise<Chart> {
  const header = 46;
  const nodes: ChartNode[] = [];
  const edges: ChartEdge[] = [];
  const frames: Frame[] = [];
  let y = header;
  let width = Math.max(150, textWidth(objectLabelText(part.title), 8.5) + 50, textWidth(part.subtitle, 6.2) + 30);
  if (part.definition) {
    const raw = newRaw();
    const chart = await run(raw, walk(part.definition as Json, `${part.id}/`, raw, depth + 1), part.direction ?? "DOWN");
    const own = { ...chart, edges: chart.edges.map((e) => ({ ...e, id: `${part.id}:${e.id}` })) };
    // Scaled to fill the box's width (its title sets it), or FRAME_WIDTH, whichever is wider.
    const k = Math.min(1, Math.max(FRAME_WIDTH, width - 32) / Math.max(1, own.width));
    const placed = shift(own, 16, y, 0, k);
    nodes.push(...placed.nodes.map((n) => ({ ...n, frame: part.id })));
    edges.push(...placed.edges.map((e) => ({ ...e, frame: part.id })));
    frames.push({ part: part.id, x: 16, y, k, chart: own });
    y += own.height * k + 12;
    width = Math.max(width, own.width * k + 32);
  }
  const ownHeight = y;
  for (const child of part.children ?? []) {
    const inner = await box(child, depth + 1);
    const placed = shift(inner, 16, y);
    nodes.push(...placed.nodes);
    edges.push(...placed.edges);
    frames.push(...placed.frames);
    y += inner.height + 12;
    width = Math.max(width, inner.width + 32);
  }
  const plain = !part.definition && !part.children?.length;
  const height = plain ? 52 : y + 4;
  nodes.unshift({
    id: `part:${part.id}`,
    key: part.title,
    subtitle: part.subtitle,
    kind: plain ? "external" : "machine",
    region: false,
    initial: false,
    depth,
    x: 0,
    y: 0,
    width,
    height,
    ...(part.children?.length && part.definition ? { ownHeight } : {}),
  });
  return { width, height, nodes, edges, frames };
}

/**
 * Lay out a whole system: each Durable Object's machine is laid out on its own,
 * placed in a box, and the boxes are arranged with the messages between them.
 */
export function layoutSystem(key: string, parts: SystemPart[], wires: SystemWire[], direction: "RIGHT" | "DOWN" = "DOWN"): Promise<Chart> {
  const cacheKey = `system:${key}:${direction}`;
  const cached = cache.get(cacheKey);
  if (cached) return cached;
  const promise = (async () => {
    const boxes = await Promise.all(parts.map((p) => box(p, 0)));
    // A wire can name a part that isn't drawn (an object dropped from its stack between
    // renders); ELK throws on an edge to a missing node, so skip those.
    const drawn = new Set(parts.map((p) => p.id));
    const shown = wires.filter((w) => drawn.has(w.source) && drawn.has(w.target));
    const graph: ElkNode = {
      id: "__system",
      layoutOptions: {
        ...LAYOUT,
        "elk.direction": direction,
        "elk.hierarchyHandling": "SEPARATE_CHILDREN",
        "elk.layered.spacing.nodeNodeBetweenLayers": "90",
        "elk.spacing.nodeNode": "40",
        "elk.layered.nodePlacement.strategy": "BRANDES_KOEPF",
      },
      children: parts.map((p, i) => ({ id: `part:${p.id}`, width: boxes[i]!.width, height: boxes[i]!.height })),
      edges: shown.map((w, i) => ({
        id: `w${i}`,
        sources: [`part:${w.source}`],
        targets: [`part:${w.target}`],
        labels: w.events.map((text) => ({ text, width: textWidth(text, 6.2) + 10, height: 16 })),
      })),
    };
    const out = await elk.layout(graph);
    const nodes: ChartNode[] = [];
    const edges: ChartEdge[] = [];
    const frames: Frame[] = [];
    for (const [i, child] of (out.children ?? []).entries()) {
      const placed = shift(boxes[i]!, child.x ?? 0, child.y ?? 0);
      nodes.push(...placed.nodes);
      edges.push(...placed.edges);
      frames.push(...placed.frames);
    }
    for (const edge of out.edges ?? []) {
      const w = shown[Number(edge.id.slice(1))]!;
      edges.push({
        id: edge.id,
        source: `part:${w.source}`,
        target: `part:${w.target}`,
        labels: w.events,
        guarded: false,
        conditions: [],
        conditionsFor: {},
        wire: true,
        points: (edge.sections ?? []).flatMap((s) => [s.startPoint, ...(s.bendPoints ?? []), s.endPoint]),
        labelBoxes: (edge.labels ?? []).map((l) => ({ text: l.text ?? "", x: l.x ?? 0, y: l.y ?? 0, width: l.width ?? 0, height: l.height ?? 0 })),
      });
    }
    return { width: out.width ?? 0, height: out.height ?? 0, nodes, edges, frames };
  })();
  cache.set(cacheKey, promise);
  // A failed layout isn't kept, so the next render tries again.
  promise.catch(() => cache.delete(cacheKey));
  return promise;
}

/** Active state ids for a state value: `{ ready: "idle" }` → `ready`, `ready.idle`. */
export function activeIds(value: unknown, prefix = ""): string[] {
  if (typeof value === "string") return [prefix ? `${prefix}.${value}` : value];
  if (value && typeof value === "object") {
    return Object.entries(value).flatMap(([k, v]) => {
      const id = prefix ? `${prefix}.${k}` : k;
      return [id, ...activeIds(v, id)];
    });
  }
  return [];
}

export const formatValue = (value: unknown): string =>
  typeof value === "string"
    ? value
    : activeIds(value)
        .filter((id, _, all) => !all.some((o) => o.startsWith(`${id}.`)))
        .join(", ");

/**
 * Transitions the journal saw that no drawn edge explains: the diagram has
 * drifted from the machine (usually a computed target in a transition function).
 */
export function missingEdges(chart: Chart, entries: ReadonlyArray<{ event: { type: string }; from: unknown; to: unknown }>, prefix = "") {
  const missing = new Map<string, string>();
  for (const e of entries) {
    if (e.from === null || e.event.type.startsWith("xstate.")) continue;
    const from = new Set(activeIds(e.from).map((id) => prefix + id));
    const to = new Set(activeIds(e.to).map((id) => prefix + id));
    const entered = [...to].filter((id) => !from.has(id));
    if (!entered.length) continue;
    const explained = chart.edges.some(
      (edge) => edge.labels.includes(e.event.type) && (to.has(edge.target) || chart.nodes.some((n) => n.id === edge.target && n.kind === "choice")),
    );
    if (!explained) missing.set(`${e.event.type}:${entered.join(",")}`, `${e.event.type} → ${formatValue(e.to)}`);
  }
  return [...missing.values()];
}

/**
 * An event as the diagram labels it. An invoked actor's done or error event is named by
 * what it invoked ("done: chargeCard"), found from its actor id ("payment.charging:0").
 */
export function eventLabel(event: { type: string; actorId?: unknown }, definition: unknown): string {
  const outcome = event.type === "xstate.done.actor" ? "done" : event.type === "xstate.error.actor" ? "error" : undefined;
  if (!outcome || typeof event.actorId !== "string") return event.type;
  const [, ...path] = event.actorId.replace(/:\d+$/, "").split(".");
  let node = definition;
  for (const key of path) node = isRecord(node) && isRecord(node.states) ? node.states[key] : undefined;
  const [invoke] = [isRecord(node) ? node.invoke : undefined].flat();
  return isRecord(invoke) && invoke.src ? `${outcome}: ${String(invoke.src)}` : event.type;
}

/** The definition an actor in `view` runs: the root machine's, or a child's by its `src`. */
export function definitionOf(view: MachineView | undefined, actor?: string) {
  if (!view) return undefined;
  if (!actor || actor === view.machineId) return view.definitions[view.machineId];
  const src = view.children.find((c) => c.id === actor)?.src;
  if (src && src in view.definitions) return view.definitions[src];
  // A child that already finished is gone from the view: fall back to the only other definition.
  const others = Object.keys(view.definitions).filter((k) => k !== view.machineId);
  const [only] = others;
  return others.length === 1 && only ? view.definitions[only] : undefined;
}

/**
 * XState's own bookkeeping: xstate.init, events no state handles, and the restore on wake.
 * An invoked actor finishing (done/error) is not: it moves the machine like any event.
 */
export const isInternalEntry = (e: { kind: string; event: { type: string } }) =>
  e.kind === "unhandled" ||
  e.kind === "restored" ||
  (e.event.type.startsWith("xstate.") && e.event.type !== "xstate.done.actor" && e.event.type !== "xstate.error.actor");

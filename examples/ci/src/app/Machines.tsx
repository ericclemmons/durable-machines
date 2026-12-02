import { Badge, Button, Text } from "@cloudflare/kumo";
import {
  Canvas,
  Dock,
  entryAt,
  formatValue,
  isInternalEntry,
  Notice,
  ObjectLabel,
  objectPurpose,
  sendTo,
  StateBody,
  stateAt,
  useAllViews,
  useClock,
  useDockOwner,
  useInspected,
  useObjectState,
  type NoticeValue,
  type PartState,
  type Point,
  type Services,
  type SystemPart,
  type SystemWire,
} from "@durable-machines/inspector";
import type { JournalEntry, MachineView } from "durable-machines/protocol";
import { useEffect, useState } from "react";
import { buildPart, useSelectedBuilds } from "./builds";
import { Deployments } from "./Deployments";
import type { ProjectContext, ProjectRecord } from "./types";

export const accountPart = (accountId: string) => `account:${accountId}`;

/** The build a part draws, if it's a build box. */
const buildOfPart = (partId: string) => {
  const at = partId.indexOf(":build:");
  return at < 0 ? undefined : { projectId: partId.slice(0, at), buildId: partId.slice(at + ":build:".length) };
};

/** The map part an address belongs to: "installation", "account:<id>", a project id, "worker", "billing" or "workflow". */
export function partOf(address: string, accountIds: readonly string[]) {
  if (address === "webhook") return "worker";
  if (address === "billing") return "billing";
  if (address === "BuildWorkflow" || address.startsWith("BuildWorkflow/")) return "workflow";
  const [cls, name = ""] = address.split("/");
  if (cls === "Installation") return "installation";
  if (cls === "Account") return accountIds.includes(name) ? accountPart(name) : undefined;
  if (cls === "Project") return name;
  return undefined;
}

/** The Account's invoked actors, as the parts they call. */
const SERVICES: Services = {
  dispatchBuild: { part: "workflow", label: "create()" },
  fetchEntitlements: { part: "billing", label: "fetch entitlements" },
};

const numberOf = (buildId: string) => Number(buildId.split("-").at(-1)) || 0;

/**
 * A Project's build boxes as of a point: one per build in flight, plus one settled build on
 * top of the stack of settled ones (the one the point is about, else the one picked in
 * Deployments, else the newest).
 */
function buildSlots(owner: string, view: MachineView, point: Point | undefined, selected: Readonly<Record<string, string>>) {
  const state = stateAt(owner, view, point);
  const ctx = state.root.context as unknown as ProjectContext;
  const entry = point?.owner === owner ? entryAt(view, point) : undefined;
  const about = entry && entry.actor !== view.machineId ? entry.actor : undefined;
  const settled = ctx.history.map((b) => b.buildId).toSorted((a, b) => numberOf(b) - numberOf(a));
  const top = settled.find((id) => id === about) ?? settled.find((id) => id === selected[ctx.projectId]) ?? settled.at(0);
  const ids = new Set([...ctx.active.map((b) => b.buildId), ...(top ? [top] : []), ...(about ? [about] : [])]);
  const valueOf = (id: string) => {
    // At a build's own event, show where that event took it. A build that reached a final
    // state is gone from the snapshot, so its value comes from the entry, or its outcome.
    const child = state.children.find((c) => c.id === id);
    if (entry?.kind === "transition" && entry.actor === id) return { value: entry.to, done: !child || child.status === "done" };
    if (child) return { value: child.value, done: child.status === "done" };
    const outcome = ctx.history.find((b) => b.buildId === id)?.outcome;
    return { value: outcome, done: Boolean(outcome) };
  };
  return { state, ids: [...ids].toSorted((a, b) => numberOf(a) - numberOf(b)), top, hidden: Math.max(0, settled.length - 1), valueOf };
}

/**
 * Every machine the run reached, on one canvas, with the Deployments table and an
 * object's state docked below it. Each build in flight has its own box inside the
 * Project that spawns it; settled builds stack behind one. With more than one
 * Account, the Installation fans out to each, and one webhook shows reaching them all.
 */
export function Machines({ accountIds, installationId, projects }: { accountIds: readonly string[]; installationId: string; projects: ProjectRecord[] }) {
  const views = new Map(useAllViews());
  const clock = useClock();
  const selectedBuilds = useSelectedBuilds();
  const point = useInspected();
  const installation = views.get(`Installation/${installationId}`);
  const accountViews = accountIds.map((id) => [id, views.get(`Account/${id}`)] as const);
  const projectViews = projects.map((p) => [p, views.get(`Project/${p.id}`)] as const);
  const ready = Boolean(installation && accountViews.every(([, v]) => v) && projectViews.every(([, v]) => v));
  const slotsAt = (at: Point | undefined) =>
    new Map(projectViews.flatMap(([p, v]) => (v ? [[p.id, buildSlots(`Project/${p.id}`, v, at, selectedBuilds)] as const] : [])));
  const slots = slotsAt(point);

  // Only machines that took part in this run appear: an object once it handled an
  // event, a build box once its Project spawned one, the Workflow once one was created.
  const took = (v: MachineView | undefined) => Boolean(v?.journal.some((e) => !isInternalEntry(e)));
  const present = new Set<string>();
  if (took(installation)) present.add("installation");
  for (const [id, v] of accountViews) if (took(v)) present.add(accountPart(id));
  for (const [p, v] of projectViews) if (took(v)) present.add(p.id);
  // A hop on its way, or waiting for Next, brings its receiver in, so its wire has somewhere to go.
  for (const address of [...clock.parked.map((p) => p.to), ...[...views.values()].flatMap((v) => v.outbox.map((o) => o.to))]) {
    const to = partOf(address, accountIds);
    if (to && to !== "workflow" && to !== "billing") present.add(to);
  }
  if (present.size) present.add("worker");
  if (
    accountViews.some(([, v]) => v?.journal.some((e) => e.event.type.startsWith("xstate.done.actor") && JSON.stringify(e.from).includes("dispatching"))) ||
    clock.parked.some((p) => p.to === "BuildWorkflow") ||
    projectViews.some(([, v]) => v?.journal.some((e) => e.source.startsWith("BuildWorkflow")))
  )
    present.add("workflow");
  // Billing once an Account refreshes its entitlements: the first load happens at boot, before any run.
  if (
    clock.parked.some((p) => p.to === "billing") ||
    accountViews.some(([, v]) => v?.journal.some((e) => e.kind === "transition" && JSON.stringify(e.from).includes("refreshing")))
  )
    present.add("billing");

  const parts: SystemPart[] = !ready
    ? []
    : [
        { id: "worker", title: "Webhook Worker", subtitle: "Verifies and decodes webhooks" },
        {
          id: "installation",
          title: `Installation/${installationId}`,
          subtitle: objectPurpose("Installation") ?? "",
          definition: installation?.definitions.installation,
          direction: "RIGHT" as const,
        },
        ...accountViews.map(([id, v]) => ({
          id: accountPart(id),
          title: `Account/${id}`,
          subtitle: objectPurpose("Account") ?? "",
          definition: v?.definitions.account,
        })),
        ...projectViews.map(([p, v]) => {
          const { ids = [], top, hidden = 0 } = slots.get(p.id) ?? {};
          return {
            id: p.id,
            title: `Project/${p.id}`,
            subtitle: `${objectPurpose("Project") ?? ""} · ${p.repo}`,
            definition: v?.definitions.project,
            children: ids.map((b): SystemPart => ({
              id: buildPart(p.id, b),
              title: `Build/${b}`,
              subtitle: `${objectPurpose("Build") ?? ""}${b === top && hidden ? ` · +${hidden} settled` : ""}`,
              definition: v?.definitions.build,
              direction: "DOWN",
              ...(b === top && hidden ? { stack: { count: hidden, text: `+${hidden} settled · pick one in Deployments` } } : {}),
            })),
          };
        }),
        { id: "billing", title: "Billing", subtitle: "Each account's build limit" },
        { id: "workflow", title: "BuildWorkflow", subtitle: "Runs the steps" },
      ].filter((p) => present.has(p.id));
  const wires: SystemWire[] = [
    { source: "worker", target: "installation", events: ["scm.event"] },
    ...accountIds.flatMap((id) => [
      { source: "installation", target: accountPart(id), events: ["scm.event"] },
      { source: accountPart(id), target: "workflow", events: ["create()"] },
      { source: accountPart(id), target: "billing", events: ["fetch entitlements"] },
    ]),
    ...projects.flatMap((p) => [
      { source: accountPart(p.accountId), target: p.id, events: ["scm.event", "build.start"] },
      { source: p.id, target: accountPart(p.accountId), events: ["build.requested", "build.finished"] },
      { source: "workflow", target: p.id, events: ["build.step", "build.completed"] },
    ]),
  ].filter((w) => present.has(w.source) && present.has(w.target));

  const part = (address: string) => partOf(address, accountIds);
  // A build's events move its own box; a settled build with no box moves nothing.
  const actorPart = (owner: string, entry: JournalEntry) => {
    const p = part(owner);
    if (!p || !owner.startsWith("Project/") || entry.actor === views.get(owner)?.machineId) return p;
    return slots.get(p)?.ids.includes(entry.actor) ? buildPart(p, entry.actor) : undefined;
  };
  const statesAt = (at: Point | undefined): PartState[] => {
    const states: PartState[] = [];
    if (installation) states.push({ part: "installation", value: stateAt(`Installation/${installationId}`, installation, at).root.value });
    for (const [id, v] of accountViews) if (v) states.push({ part: accountPart(id), value: stateAt(`Account/${id}`, v, at).root.value });
    for (const [p, s] of slotsAt(at)) {
      states.push({ part: p, value: s.state.root.value });
      for (const b of s.ids) states.push({ part: buildPart(p, b), ...s.valueOf(b) });
    }
    return states;
  };

  const ownerOf = (p: string) => {
    const build = buildOfPart(p);
    if (build) return `Project/${build.projectId}`;
    const account = accountIds.find((id) => accountPart(id) === p);
    if (account) return `Account/${account}`;
    return p === "installation" ? `Installation/${installationId}` : projects.some((x) => x.id === p) ? `Project/${p}` : undefined;
  };
  const owner = useDockOwner(ownerOf, `Installation/${installationId}`);
  const ownerView = views.get(owner);
  const isProject = owner.startsWith("Project/");
  // The build the dock shows with its Project: the point's, else the one picked, else the newest box.
  const ownerSlots = isProject && ownerView ? slots.get(owner.slice("Project/".length)) : undefined;
  const pointEntry = point?.owner === owner && ownerView ? entryAt(ownerView, point) : undefined;
  const picked = selectedBuilds[owner.slice("Project/".length)];
  const buildId = [pointEntry?.actor, picked, ownerSlots?.ids.at(-1)].find((id) => id && ownerSlots?.ids.includes(id));
  const state = useObjectState(owner, point, (snap) => {
    const child = buildId ? snap.children.find((c) => c.id === buildId) : undefined;
    return child ? { [`build ${child.id.replace(/^.*-(\d+)$/, "#$1")}`]: { status: child.status, value: child.value, context: child.context } } : {};
  });
  const [notice, setNotice] = useState<NoticeValue>();
  useEffect(() => setNotice(undefined), [owner]);
  const command = async (event: { type: string; [k: string]: unknown }) => {
    const result = await sendTo(owner, event);
    setNotice(result.ok ? { ok: true, text: `${event.type} accepted → ${formatValue(result.value)}` } : { ok: false, text: result.error });
  };
  const asOf = point && <Badge variant="purple">As of {new Date(point.at).toLocaleTimeString([], { hour12: false })}</Badge>;

  return (
    <Canvas
      parts={parts}
      wires={wires}
      partOf={part}
      actorPart={actorPart}
      statesAt={statesAt}
      services={SERVICES}
      ready={ready}
      emptyText="No machine has run yet. Machines appear here as the scenario reaches them."
      dock={
        <Dock
          sections={[
            {
              grow: 3,
              label: (
                <>
                  <Text size="sm" bold>
                    Deployments
                  </Text>
                  {asOf}
                </>
              ),
              body: <Deployments projects={projects} point={point} />,
            },
            {
              grow: 2,
              label: (
                <>
                  <Text size="sm" bold>
                    State
                  </Text>
                  <ObjectLabel address={owner} className="min-w-0 text-sm text-kumo-subtle" />
                </>
              ),
              actions: (
                <>
                  {!state.missing && (
                    <Badge variant="orange">
                      <span className="truncate font-mono text-[0.9em]">{formatValue(state.value)}</span>
                    </Badge>
                  )}
                  {isProject && !point && (
                    <Button variant="secondary-destructive" size="xs" onClick={() => void command({ type: "build.approve", buildId: 42 })}>
                      Send invalid event
                    </Button>
                  )}
                </>
              ),
              body: (
                <StateBody state={state}>
                  <Notice value={notice} />
                </StateBody>
              ),
            },
          ]}
        />
      }
    />
  );
}

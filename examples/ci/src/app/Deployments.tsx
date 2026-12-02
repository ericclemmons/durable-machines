import { Badge, Button, Table, Text } from "@cloudflare/kumo";
import { activeIds, ObjectLabel, sendTo, setSelectedNode, stateAt, useAllViews, type Point } from "@durable-machines/inspector";
import { CaretDownIcon, CaretUpIcon, GitBranchIcon, XIcon } from "@phosphor-icons/react";
import { useState, type ReactNode } from "react";
import { buildPart, selectBuild } from "./builds";
import type { BuildContext, ProjectContext, ProjectRecord } from "./types";
import { EnvBadge, OutcomeBadge, shortSha } from "./ui";

const STEPS = ["cloning", "installing", "building", "deploying"] as const;
const STEP_LABEL: Record<(typeof STEPS)[number], string> = { cloning: "Clone", installing: "Install", building: "Build", deploying: "Deploy" };

/** The BuildWorkflow's name for each step, as a settled build reports where it stopped. */
const WORKFLOW_STEP: Record<string, number> = { clone: 0, install: 1, build: 2, deploy: 3 };

/**
 * One bar per step. Running: done steps, then the current one pulsing. Settled: how far it
 * got, with the step it failed on in red.
 */
function StepBar({ current, outcome }: { current: number; outcome?: string }) {
  const reached = outcome === "succeeded" ? STEPS.length : current;
  return (
    <span className="flex gap-0.5" aria-hidden>
      {STEPS.map((step, i) => (
        <span
          key={step}
          className={`h-1.5 w-4 rounded-full ${
            i < reached
              ? "bg-sky-600"
              : i === current && outcome === "failed"
                ? "bg-kumo-danger"
                : i === current && outcome
                  ? "bg-neutral-400"
                  : i === current
                    ? "animate-pulse bg-sky-500"
                    : "bg-kumo-tint"
          }`}
        />
      ))}
    </span>
  );
}

function Progress({ value }: { value: unknown }) {
  const ids = activeIds(value);
  const current = STEPS.findIndex((s) => ids.includes(`running.${s}`) || ids.includes(s));
  const step = STEPS[current];
  const label = step ? STEP_LABEL[step] : "Queued";
  return (
    <span className="inline-flex items-center gap-2" aria-label={step ? `Running: ${label}` : "Queued"}>
      <Badge variant="neutral" appearance="dot">
        {label}
      </Badge>
      <StepBar current={current} />
    </span>
  );
}

const ago = (at: number | undefined) => {
  if (!at) return "—";
  const s = Math.max(0, Math.round((Date.now() - at) / 1000));
  return s < 60 ? `${s}s ago` : `${Math.round(s / 60)}m ago`;
};

/** A span of time: "<1s", "45s", "2m 5s". */
const span = (ms: number) => {
  if (ms < 1000) return "<1s";
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
};

type SortKey = "status" | "account" | "project" | "updated";
type Sort = { key: SortKey; desc: boolean };

/** A column header you can click to sort by, with its direction shown. */
function SortHead({ sort, by, onSort, children }: { sort: Sort; by: SortKey; onSort: (sort: Sort) => void; children: ReactNode }) {
  const on = sort.key === by;
  const Icon = on && !sort.desc ? CaretUpIcon : CaretDownIcon;
  return (
    <Table.Head aria-sort={on ? (sort.desc ? "descending" : "ascending") : "none"}>
      <button
        type="button"
        onClick={() => onSort({ key: by, desc: on ? !sort.desc : by === "updated" })}
        className="inline-flex items-center gap-1 font-semibold"
      >
        {children}
        <Icon aria-hidden className={on ? "text-kumo-strong" : "text-kumo-subtle opacity-40"} />
      </button>
    </Table.Head>
  );
}

type Row = {
  projectId: string;
  accountId: string;
  buildId: string;
  buildNumber: number;
  branch: string;
  sha: string;
  message: string;
  environment: string;
  fromFork: boolean;
  status: "awaiting_approval" | "active" | string;
  value?: unknown;
  error?: string | null;
  startedAt?: number | null;
  finishedAt?: number | null;
  /** When the build last changed: its newest journal entry. */
  updatedAt?: number;
  /** The step a settled build stopped on: the BuildWorkflow's name for it. */
  step?: string | null;
};

const waiting = (row: Row) => row.status === "active" || row.status === "awaiting_approval";

/**
 * What the Workers Builds dashboard shows: every build of these accounts' projects,
 * most recently changed first, as of `point` or live. Click a row to focus its build
 * machine. Actions change the live system, so an earlier event's view has none.
 */
export function Deployments({ projects, point }: { projects: ProjectRecord[]; point?: Point }) {
  const views = new Map(useAllViews());
  // Most recently changed first, like the Workers Builds dashboard.
  const [sort, setSort] = useState<Sort>({ key: "updated", desc: true });
  const rows: Row[] = [];
  for (const p of projects) {
    const key = `Project/${p.id}`;
    const view = views.get(key);
    if (!view) continue;
    const state = stateAt(key, view, point);
    const ctx = state.root.context as unknown as ProjectContext;
    // A build's journal entries, as of the point: when it last changed, started and settled.
    const times = (buildId: string) => {
      const entries = view.journal.filter((e) => e.actor === buildId && e.kind === "transition" && (!point || e.at <= point.at));
      return { updatedAt: entries.at(-1)?.at, startedAt: entries.find((e) => e.event.type === "build.started")?.at };
    };
    for (const b of ctx.active) {
      const child = state.children.find((c) => c.id === b.buildId);
      const build = child?.context as unknown as BuildContext | undefined;
      rows.push({
        ...b,
        projectId: p.id,
        accountId: p.accountId,
        status: b.phase === "awaiting_approval" ? "awaiting_approval" : "active",
        value: child?.value,
        startedAt: build?.startedAt,
        updatedAt: times(b.buildId).updatedAt,
      });
    }
    for (const b of ctx.history) {
      const { updatedAt, startedAt } = times(b.buildId);
      rows.push({
        ...b,
        projectId: p.id,
        accountId: p.accountId,
        status: b.outcome,
        error: b.error,
        step: b.step,
        startedAt,
        finishedAt: updatedAt,
        updatedAt,
      });
    }
  }
  // Several accounts: say whose each build is, so one webhook's builds across accounts line up.
  const multiAccount = new Set(projects.map((p) => p.accountId)).size > 1;
  const compare: Record<SortKey, (a: Row, b: Row) => number> = {
    status: (a, b) => a.status.localeCompare(b.status),
    account: (a, b) => a.accountId.localeCompare(b.accountId),
    project: (a, b) => a.projectId.localeCompare(b.projectId),
    updated: (a, b) => (a.updatedAt ?? 0) - (b.updatedAt ?? 0),
  };
  // Ties go by build: newest first when descending.
  rows.sort((a, b) => {
    const order = compare[sort.key](a, b) || a.buildNumber - b.buildNumber || a.buildId.localeCompare(b.buildId);
    return sort.desc ? -order : order;
  });

  const focus = (row: Row) => {
    selectBuild(row.projectId, row.buildId);
    setSelectedNode(`part:${buildPart(row.projectId, row.buildId)}`);
  };
  const command = (row: Row, type: string) => void sendTo(`Project/${row.projectId}`, { type, buildId: row.buildId });

  return (
    <section className="min-h-0">
      <Table>
        <Table.Header variant="compact">
          <Table.Row>
            <SortHead sort={sort} by="status" onSort={setSort}>
              Status
            </SortHead>
            {multiAccount && (
              <SortHead sort={sort} by="account" onSort={setSort}>
                Account
              </SortHead>
            )}
            <SortHead sort={sort} by="project" onSort={setSort}>
              Project
            </SortHead>
            <Table.Head>Commit</Table.Head>
            <SortHead sort={sort} by="updated" onSort={setSort}>
              Updated
            </SortHead>
            <Table.Head>
              <span className="sr-only">Actions</span>
            </Table.Head>
          </Table.Row>
        </Table.Header>
        <Table.Body>
          {rows.length === 0 && (
            <Table.Row>
              <Table.Cell colSpan={multiAccount ? 6 : 5}>
                <Text variant="secondary">No builds yet. Pick a scenario and press play.</Text>
              </Table.Cell>
            </Table.Row>
          )}
          {rows.map((row) => (
            <Table.Row key={row.buildId} onClick={() => focus(row)} className="row-enter cursor-pointer hover:bg-kumo-tint">
              <Table.Cell className="whitespace-nowrap">
                {row.status === "active" ? (
                  <Progress value={row.value} />
                ) : row.status === "awaiting_approval" ? (
                  <Badge variant="warning">Awaiting approval</Badge>
                ) : (
                  <span className="inline-flex items-center gap-2">
                    <OutcomeBadge outcome={row.status} />
                    {(row.step || row.status === "succeeded") && (
                      <StepBar current={row.step ? (WORKFLOW_STEP[row.step] ?? -1) : STEPS.length} outcome={row.status} />
                    )}
                  </span>
                )}
              </Table.Cell>
              {multiAccount && (
                <Table.Cell className="whitespace-nowrap">
                  <ObjectLabel address={`Account/${row.accountId}`} showKind={false} />
                </Table.Cell>
              )}
              <Table.Cell className="whitespace-nowrap">
                <span className="grid min-w-max">
                  <ObjectLabel address={`Project/${row.projectId}`} showKind={false} />
                  <span className="text-xs text-kumo-subtle">Build #{row.buildNumber}</span>
                </span>
              </Table.Cell>
              <Table.Cell className="max-w-0 w-full overflow-hidden">
                <span className="grid min-w-0">
                  <span className="truncate">{row.error ?? row.message}</span>
                  <span className="flex min-w-0 items-center gap-1.5 text-xs text-kumo-subtle">
                    <EnvBadge env={row.environment} />
                    {row.fromFork && <Badge variant="warning">Fork</Badge>}
                    <GitBranchIcon aria-hidden className="shrink-0" />
                    <span className="truncate">{row.branch}</span>
                    <code className="font-mono text-[0.9em]">{shortSha(row.sha)}</code>
                  </span>
                </span>
              </Table.Cell>
              <Table.Cell
                className="whitespace-nowrap text-kumo-subtle"
                title={[
                  row.startedAt && `Started ${new Date(row.startedAt).toLocaleTimeString()}`,
                  row.finishedAt && `Finished ${new Date(row.finishedAt).toLocaleTimeString()}`,
                ]
                  .filter(Boolean)
                  .join("\n")}
              >
                <span className="grid">
                  <span>{ago(row.updatedAt)}</span>
                  {/* What "updated" doesn't say: how long it ran, or that it never started. */}
                  <span className="text-xs">
                    {row.startedAt && row.finishedAt
                      ? `took ${span(row.finishedAt - row.startedAt)}`
                      : row.startedAt
                        ? `running ${span(Date.now() - row.startedAt)}`
                        : waiting(row)
                          ? "not started"
                          : "never started"}
                  </span>
                </span>
              </Table.Cell>
              <Table.Cell className="w-px whitespace-nowrap" onClick={(e) => e.stopPropagation()}>
                {!point && (
                  <span className="flex items-center justify-end gap-1">
                    {row.status === "awaiting_approval" && (
                      <>
                        <Button variant="primary" size="xs" onClick={() => command(row, "build.approve")}>
                          Approve
                        </Button>
                        <Button variant="secondary" size="xs" onClick={() => command(row, "build.reject")}>
                          Reject
                        </Button>
                      </>
                    )}
                    {waiting(row) && (
                      <Button
                        variant="ghost"
                        shape="square"
                        size="xs"
                        icon={XIcon}
                        aria-label={`Cancel build #${row.buildNumber}`}
                        onClick={() => command(row, "build.cancel")}
                      />
                    )}
                  </span>
                )}
              </Table.Cell>
            </Table.Row>
          ))}
        </Table.Body>
      </Table>
    </section>
  );
}

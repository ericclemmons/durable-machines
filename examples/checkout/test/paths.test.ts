// Model-based tests: every path the model finds, run against the real Durable Objects.
import { assertTestCoverage, formatTestCoverage } from "@xstate/test/paths";
import { afterAll, describe, expect, it } from "vitest";
import { observed, runPath } from "./driver";
import { orderUniverse, paymentUniverse, planOrderPaths } from "./model";

const { paths, coverage } = await planOrderPaths();

it("plans paths that reach every state and every transition branch of the Order", () => {
  // `transitions` stays below 1: the root and `payment` `outbox.failed` and `declined` `PAID` need a fault.
  assertTestCoverage(coverage, { states: 1, stateNodes: 1, transitionTargets: 1, transitionPairs: 1 });
  console.log(formatTestCoverage(coverage).split("\nevent cases:")[0]);
});

describe.concurrent.each([
  { mode: "live", evict: false },
  { mode: "evicted after every step", evict: true },
])("checkout paths, $mode", ({ evict }) => {
  it.for(paths.map((path, i) => ({ ...path, i })))("$name", async (path) => {
    await runPath(path, `${evict ? "evicted" : "live"}-${path.i}`, { evict });
  });
});

afterAll(() => {
  const report = (name: string, universe: ReturnType<typeof orderUniverse>, seen: (typeof observed)["order"]) => {
    const missing = [...universe.reachable.edges].filter((e) => !seen.edges.has(e));
    const unexpected = [...seen.edges].filter((e) => !universe.all.edges.has(e));
    const unreachable = [...universe.all.edges].filter((e) => !universe.reachable.edges.has(e));
    console.log(
      [
        `${name}: states ${[...universe.all.states].filter((s) => seen.states.has(s)).length}/${universe.all.states.size}, transitions ${[...universe.all.edges].filter((e) => seen.edges.has(e)).length}/${universe.all.edges.size}`,
        ...unreachable.map((e) => `  needs a fault, not run here: ${e}`),
      ].join("\n"),
    );
    // Every transition the running system can take was taken, and it took none the model doesn't have.
    expect(missing, `${name}: transitions no path took`).toEqual([]);
    expect(unexpected, `${name}: transitions the model doesn't have`).toEqual([]);
  };
  report("Order", orderUniverse(), observed.order);
  report("Payment", paymentUniverse(), observed.payment);
});

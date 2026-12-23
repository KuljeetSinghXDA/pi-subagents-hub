/**
 * widget.bench.ts — the two always-on surfaces, `AgentWidget` and `FleetList`.
 *
 * `AgentWidget` no longer draws a widget: its 80 ms tick updates the status
 * bar, scanning `listAgents()` once per `update()` and writing `setStatus`
 * only when the text changes. `FleetList` still renders below the editor and
 * its 200 ms `update()` snapshots the roster once per call.
 *
 * `render` and `update` are measured apart because they run at different rates
 * (per frame vs. an 80 ms timer plus ~10 call sites in index.ts) and a
 * regression in one says nothing about the other.
 *
 * Cleanup is in `afterAll`, NOT in tinybench's per-task `teardown`: that hook
 * fires between the warmup and sampling phases, and `dispose()` unregisters the
 * widget by calling `setWidget(key, undefined)`. The first version of this file
 * disposed in `teardown` and reported 33 million renders per second — it was
 * measuring an unregistered widget returning an empty array.
 */
import { afterAll, bench, describe } from "vitest";
import { AgentWidget } from "../../src/ui/agent-widget.js";
import { FleetList } from "../../src/ui/fleet-list.js";
import { makeFleet, mountFleet, mountWidget } from "../helpers/perf-fixtures.js";

/** Fleet sizes: one agent, a normal fan-out, and a pathological one. */
const SIZES = [1, 10, 100];

/** Everything mounted here, torn down once at the end (FleetList holds a timer). */
const mounted: { dispose: () => void }[] = [];
function track<T extends { dispose: () => void }>(m: T): T {
  mounted.push(m);
  return m;
}
afterAll(() => {
  for (const m of mounted) m.dispose();
});

describe("AgentWidget.update (80ms timer + ~10 call sites)", () => {
  for (const n of SIZES) {
    const w = track(mountWidget(AgentWidget, makeFleet({ running: n })));
    bench(`${n} agents`, () => {
      w.update();
    });
  }
});

describe("FleetList.render (per TUI frame, below the editor)", () => {
  for (const n of SIZES) {
    const f = track(mountFleet(FleetList, makeFleet({ running: n })));
    bench(`${n} agents`, () => {
      f.render(120);
    });
  }
});

describe("FleetList.update (200ms timer)", () => {
  for (const n of SIZES) {
    const f = track(mountFleet(FleetList, makeFleet({ running: n })));
    bench(`${n} agents`, () => {
      f.update();
    });
  }
});

/**
 * lost-work-fork.test.ts — fork-specific integration checks for #486:
 * - parked agents/workflows are reported by the pause hint, not the lost notice;
 * - a detached spawn with `isBackground` undefined is still covered;
 * - a foreground resume replaces the lost saved record with a completed one.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.js", async () => {
  const actual = await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js");
  return { ...actual, runAgent: vi.fn(), resumeAgent: vi.fn() };
});

import { findLostAgentEntries } from "../src/agent-record-entry.js";
import { runAgent } from "../src/agent-runner.js";
import subagentsExtension from "../src/index.js";
import { PauseStore, resolvePauseStorePath } from "../src/pause-store.js";
import { findLostWorkflowRuns } from "../src/workflow/entry.js";
import { ctx, flush, type Hermetic, hermeticDir, makePi, textOf } from "./helpers/boot-extension.js";

const MANAGER_KEY = Symbol.for("pi-subagents:manager");
let hermetic: Hermetic | undefined;
let booted: Map<string, any> | undefined;

beforeEach(() => {
  vi.mocked(runAgent).mockReset();
});

afterEach(async () => {
  await booted?.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" });
  delete (globalThis as any)[MANAGER_KEY];
  booted = undefined;
  hermetic?.restore();
  hermetic = undefined;
});

function stubSession(file: string | undefined) {
  return {
    steer: vi.fn().mockResolvedValue(undefined),
    dispose: vi.fn(),
    subscribe: vi.fn(() => () => {}),
    messages: [],
    getActiveToolNames: vi.fn(() => []),
    sessionManager: { getSessionFile: () => file },
  } as any;
}

function heldRun(file: string | undefined) {
  vi.mocked(runAgent).mockImplementation((_c: any, _t: any, _p: any, opts: any) => {
    const session = stubSession(file);
    queueMicrotask(() => opts.onSessionCreated?.(session));
    return new Promise((resolve) => {
      opts.signal?.addEventListener("abort", () => resolve({ responseText: "", session, aborted: true, steered: false }));
    }) as any;
  });
}

function boot(branch: any[], settings: Record<string, unknown> = {}) {
  hermetic ??= hermeticDir({ settings: { schedulingEnabled: false, outputTranscript: false, ...settings } });
  delete (globalThis as any)[MANAGER_KEY];
  const b = makePi();
  b.pi.appendEntry = vi.fn((customType: string, data: unknown) => branch.push({ type: "custom", customType, data }));
  subagentsExtension(b.pi);
  booted = b.lifecycle;
  const context = ctx({
    isIdle: () => true,
    sessionManager: { getSessionId: vi.fn(() => "s1"), getBranch: vi.fn(() => branch) },
  });
  const start = () => b.lifecycle.get("session_start")?.({ type: "session_start", reason: "startup" }, context);
  const shutdown = () => b.lifecycle.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" }, context);
  const prompt = async () =>
    (await b.lifecycle.get("before_agent_start")?.(
      { type: "before_agent_start", prompt: "next", systemPromptOptions: { contextFiles: [] } },
      context,
    ))?.message;
  return { b, context, start, shutdown, prompt };
}

describe("lost work in the fork", () => {
  it("does not report a /pause-parked agent or workflow as lost", async () => {
    const branch: any[] = [];
    const first = boot(branch, { workflowsEnabled: true });
    const sessionFile = join(hermetic!.dir, "paused-agent.jsonl");
    await first.start();
    writeFileSync(sessionFile, "");
    heldRun(sessionFile);

    await first.b.tools.get("Agent").execute(
      "tc-a",
      { prompt: "go", description: "paused worker", subagent_type: "Explore", run_in_background: true },
      undefined, undefined, first.context,
    );
    await flush();
    const script = 'export const meta = { name: "paused-flow", description: "d" };\nawait agent("held");\nreturn 1;\n';
    await first.b.tools.get("SubagentWorkflow").execute(
      "tc-wf", { script }, undefined, undefined, first.context,
    );
    await flush();

    await first.b.commands.get("pause").handler("", first.context);
    await flush();
    await first.shutdown();
    delete (globalThis as any)[MANAGER_KEY];
    booted = undefined;

    // No lost-agent or lost-workflow entry should be reported on the next session.
    expect(findLostAgentEntries(branch, () => false)).toEqual([]);
    expect(findLostWorkflowRuns(branch, () => false)).toEqual([]);

    const second = boot(branch, { workflowsEnabled: true });
    await second.start();
    expect(second.b.pi.events.emit).toBeDefined();
    const notice = await second.prompt();
    expect(notice).toBeUndefined();
    expect(second.context.ui.notify.mock.calls.map((c: any[]) => String(c[0])).join("\n")).toContain("paused here");
  });

  it("reports a detached spawn whose isBackground is undefined", async () => {
    const branch: any[] = [];
    const first = boot(branch);
    const sessionFile = join(hermetic!.dir, "detached.jsonl");
    writeFileSync(sessionFile, "");
    await first.start();
    heldRun(sessionFile);
    const manager = (globalThis as any)[MANAGER_KEY].manager;
    const id = manager.spawn(first.b.pi, first.context, "Explore", "go", {
      description: "detached worker",
      // isBackground omitted: RPC-style detached spawn.
    });
    await flush();

    const saved = branch.filter(e => e.customType === "subagents:record").at(-1)?.data;
    expect(saved).toMatchObject({ id, status: "running", background: true });

    // Crash without a clean shutdown; the next session reports the lost agent.
    delete (globalThis as any)[MANAGER_KEY];
    booted = undefined;
    const second = boot(branch);
    await second.start();
    const notice = await second.prompt();
    expect(notice?.content).toContain(`<task-id>${id}</task-id>`);
  });

  it("clears an agent's lost record when it is resumed in the foreground", async () => {
    const branch: any[] = [{
      type: "custom",
      customType: "subagents:record",
      data: {
        id: "a1b2c3d4e5f6a7b8c",
        type: "Explore",
        description: "resumable worker",
        status: "stopped",
        stopReason: "session_end",
        startedAt: 1,
        completedAt: 2,
        sessionFile: "",
        handle: "explore",
        background: true,
      },
    }];
    const first = boot(branch);
    const file = join(hermetic!.dir, "resume-me.jsonl");
    writeFileSync(file, "");
    branch[0].data.sessionFile = file;
    await first.start();
    vi.mocked(runAgent).mockImplementation(async (_c: any, _t: any, _p: any, opts: any) => {
      const session = stubSession(file);
      opts.onSessionCreated?.(session);
      return { responseText: "RESUMED-OK", session, aborted: false, steered: false };
    });

    const res = await first.b.tools.get("Agent").execute(
      "tc-resume",
      { prompt: "continue", description: "resumable worker", subagent_type: "Explore", resume: "a1b2c3d4e5f6a7b8c", run_in_background: false },
      undefined, undefined, first.context,
    );
    expect(textOf(res)).toContain("RESUMED-OK");

    const latest = branch.filter(e => e.customType === "subagents:record").at(-1)?.data;
    expect(latest).toMatchObject({ id: "a1b2c3d4e5f6a7b8c", status: "completed" });
    expect(latest.background).toBeUndefined();
    expect(findLostAgentEntries(branch, () => false)).toEqual([]);
  });
});

describe("lost record and /pause manifest overlap", () => {
  it("/continue after an @handle revive refuses cleanly instead of re-spawning the same id", async () => {
    const branch: any[] = [];
    const first = boot(branch);
    const file = join(hermetic!.dir, "parked.jsonl");
    writeFileSync(file, "");
    branch.push({
      type: "custom",
      customType: "subagents:record",
      data: {
        id: "a1b2c3d4e5f6a7b8c",
        type: "Explore",
        description: "parked worker",
        status: "paused",
        startedAt: 1,
        completedAt: 2,
        sessionFile: file,
        handle: "explore",
        background: true,
      },
    });
    const store = new PauseStore(resolvePauseStorePath(hermetic!.dir, "s1"));
    store.replace([{
      id: "a1b2c3d4e5f6a7b8c",
      type: "Explore",
      handle: "explore",
      description: "parked worker",
      sessionFile: file,
      pausedAt: "2026-01-01T00:00:00.000Z",
    }]);
    await first.start();
    heldRun(file);

    const mention = await first.b.lifecycle.get("input")(
      { type: "input", text: "@explore continue the review", source: "interactive" },
      first.context,
    );
    await flush();
    expect(mention).toEqual({ action: "handled" });
    expect(vi.mocked(runAgent)).toHaveBeenCalledTimes(1);

    await first.b.commands.get("continue").handler("", first.context);
    await flush();

    // The live record owns the id now, so /continue drops the stale manifest
    // row instead of trying to reclaim a live id (which would refuse).
    expect(vi.mocked(runAgent)).toHaveBeenCalledTimes(1);
    expect(store.list()).toEqual([]);
    const notices = first.context.ui.notify.mock.calls.map((c: any[]) => String(c[0]));
    expect(notices.some((n: string) => /already handled|Continued/.test(n))).toBe(true);
  });
});

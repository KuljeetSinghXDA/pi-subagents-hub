/**
 * workflow-activity.test.ts — live activity tracking for workflow-run children.
 *
 * The hub's run pages read `agentActivity` for a running child's live tail; the
 * Agent tool, RPC and direct-mode spawns all register a tracker there, but the
 * workflow host's `spawnAgent`/`resumeAgent` did not — so run-owned children
 * never showed tool calls, only a transcript-scan fallback with raw tool output
 * lines. These tests pin the tracker wiring and the hub tail's extraction rules.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.js", () => ({
  runAgent: vi.fn(),
  resumeAgent: vi.fn(),
}));

vi.mock("../src/worktree.js", () => ({
  createWorktree: vi.fn(),
  cleanupWorktree: vi.fn(async () => ({ hasChanges: false })),
  pruneWorktrees: vi.fn(async () => {}),
  isWorktreeIsolationEnabled: vi.fn(() => false),
}));

import { AgentManager } from "../src/agent-manager.js";
import { resumeAgent, runAgent } from "../src/agent-runner.js";
import { registerAgents } from "../src/agent-types.js";
import type { AgentActivity } from "../src/ui/agent-widget.js";
import { buildAgentLogLines } from "../src/ui/hub/hub-log-view.js";
import { buildActivityLines, runAgentLive, runAgentTail } from "../src/ui/hub/hub-panes.js";
import { createWorkflowHost } from "../src/workflow/host.js";
import type { WorkflowSpawnRequest } from "../src/workflow/runtime.js";
import { ctx } from "./helpers/boot-extension.js";

const pi = {} as any;

const spawnRequest = (overrides: Partial<WorkflowSpawnRequest> = {}): WorkflowSpawnRequest => ({
  agentId: "wf-agent-0",
  index: 0,
  prompt: "do the thing",
  label: "impl",
  agentType: "general-purpose",
  ...overrides,
});

/** Fires the callbacks a real run would fire, mid-run, then settles. */
function childEmitsActivity(during: (activity: AgentActivity | undefined) => void) {
  vi.mocked(runAgent).mockImplementation(async (_ctx: any, _type: any, _prompt: any, opts: any) => {
    // Let spawn()'s synchronous tail — onSpawned, where the tracker registers — run first.
    await new Promise((resolve) => setTimeout(resolve, 0));
    opts.onSessionCreated?.({ dispose: vi.fn() } as any);
    // The map is keyed by record id, known to the test only via the closure
    // over the host's registration — so the probe looks the entry up by value.
    let activity: AgentActivity | undefined;
    opts.onToolActivity?.({ type: "start", toolName: "read", toolCallId: "t1", args: { path: "src/a.ts" } });
    opts.onTextDelta?.("working\n", "working\n");
    for (const entry of probe.values()) {
      if (entry.activeTools.has("t1")) activity = entry;
    }
    during(activity);
    opts.onToolActivity?.({ type: "end", toolName: "read", toolCallId: "t1" });
    return { responseText: "done", session: { dispose: vi.fn() } as any, aborted: false, steered: false };
  });
}

let manager: AgentManager;
/** The map the production wiring passes to the workflow host; tests probe it directly. */
const probe = new Map<string, AgentActivity>();

beforeEach(() => {
  vi.mocked(runAgent).mockReset();
  vi.mocked(resumeAgent).mockReset();
  registerAgents(new Map());
  manager = new AgentManager();
  probe.clear();
});

describe("workflow child activity tracking", () => {
  it("registers a tracker for a spawned child, with tool calls and streamed text", async () => {
    let seen: AgentActivity | undefined;
    childEmitsActivity((activity) => {
      expect(activity).toBeDefined();
      expect(activity!.activeTools.get("t1")).toEqual({ toolName: "read", args: { path: "src/a.ts" } });
      expect(activity!.responseText).toBe("working\n");
      seen = activity;
    });
    const host = createWorkflowHost({ pi, ctx: ctx({}), manager, agentActivity: probe });
    const result = await host.spawnAgent(spawnRequest({}));
    expect(result.ok).toBe(true);
    expect(seen).toBeDefined();
  });

  it("drops the tracker entry when the child settles", async () => {
    childEmitsActivity(() => {});
    const host = createWorkflowHost({ pi, ctx: ctx({}), manager, agentActivity: probe });
    const result = await host.spawnAgent(spawnRequest({}));
    expect(result.ok).toBe(true);
    expect(probe.size).toBe(0);
  });

  it("tracks a resumed workflow child too", async () => {
    childEmitsActivity(() => {});
    const host = createWorkflowHost({ pi, ctx: ctx({}), manager, agentActivity: probe });
    const spawned = await host.spawnAgent(spawnRequest({}));
    expect(spawned.ok).toBe(true);
    vi.mocked(resumeAgent).mockImplementation(async (_session: any, promptOrOpts: any, optsArg: any) => {
      // resumeAgent takes (session, options) for a bare continuation and
      // (session, prompt, options) with a prompt; the callbacks ride last.
      const opts = typeof promptOrOpts === "string" ? optsArg : promptOrOpts;
      opts?.onToolActivity?.({ type: "start", toolName: "bash", toolCallId: "t2", args: { command: "npm test" } });
      for (const entry of probe.values()) {
        expect(entry.activeTools.get("t2")).toEqual({ toolName: "bash", args: { command: "npm test" } });
      }
      opts?.onToolActivity?.({ type: "end", toolName: "bash", toolCallId: "t2" });
      return { text: "resumed", aborted: false, steered: false };
    });
    const result = await host.resumeAgent("wf-agent-0", undefined, () => {});
    expect(result.ok).toBe(true);
  });
});

describe("runAgentTail extraction", () => {
  const msg = (role: string, text: string) => ({ role, content: [{ type: "text", text }] });

  it("between turns, a tracked agent keeps its newest narration — never the tool output", () => {
    const activity: AgentActivity = {
      activeTools: new Map(),
      toolUses: 1,
      responseText: "",
      turnCount: 2,
    };
    const record = { session: { messages: [msg("assistant", "old narration"), msg("toolResult", "json output\n}")] } };
    expect(runAgentTail(record as any, activity)).toBe("old narration");
  });

  it("a tracked agent with no narration shows its last completed call, past tense", () => {
    const activity: AgentActivity = {
      activeTools: new Map(),
      lastTool: { toolName: "grep", args: { pattern: "max turns" } },
      toolUses: 3,
      responseText: "",
      turnCount: 2,
    };
    const record = { session: { messages: [msg("toolResult", "src/runner/extension-scope.ts:23:export function extensionCanonicalName(extPath: string): string {")] } };
    expect(runAgentTail(record as any, activity)).toBe("searched 'max turns'");
  });

  it("shows the completed tool call when a tool finished after earlier narration", () => {
    const activity: AgentActivity = {
      activeTools: new Map(),
      lastTool: { toolName: "read", args: { path: "src/config.ts" } },
      lastActivity: "tool",
      toolUses: 1,
      responseText: "I'll start by reading the config.",
      turnCount: 1,
    };
    expect(runAgentTail(undefined, activity)).toBe("read src/config.ts");
  });

  it("shows the newer narration when agent spoke after completing a tool", () => {
    const activity: AgentActivity = {
      activeTools: new Map(),
      lastTool: { toolName: "read", args: { path: "src/config.ts" } },
      lastActivity: "text",
      toolUses: 1,
      responseText: "Config is valid. Proceeding.",
      turnCount: 2,
    };
    expect(runAgentTail(undefined, activity)).toBe("Config is valid. Proceeding.");
  });

  it("shows the newest assistant line when the agent spoke last", () => {
    const record = { session: { messages: [msg("toolResult", "{\n  \"key\": \"value\"\n}"), msg("assistant", "Reading the config now.")] } };
    expect(runAgentTail(record as any, undefined)).toBe("Reading the config now.");
  });

  it("a structured child's JSON payload is not a tail — lands on the last contentful line", () => {
    const record = { session: { messages: [msg("assistant", "Here is the result:\n{\n  \"summary\": \"all green\"\n}")] } };
    expect(runAgentTail(record as any, undefined)).toBe("\"summary\": \"all green\"");
  });

  it("tool output never becomes the tail, even with no narration after it", () => {
    const record = { session: { messages: [msg("assistant", "Checking the config."), msg("toolResult", "{\n  \"key\": \"value\"\n}")] } };
    expect(runAgentTail(record as any, undefined)).toBe("Checking the config.");
  });

  it("a transcript with only tool results and no tracker shows thinking…, not grep debris", () => {
    const record = { session: { messages: [msg("toolResult", "--- exports ---\n30:const RESERVED_IN_TYPE = \":\";"), msg("toolResult", "src/auth.ts\nsrc/session.ts\n(truncated)")] } };
    expect(runAgentTail(record as any, undefined)).toBe("thinking…");
  });

  it("keeps showing the agent's last narration while it composes the next message", () => {
    const activity: AgentActivity = { activeTools: new Map(), toolUses: 1, responseText: "Files read in full (43 + 182 + 297 = 522 lines).", turnCount: 3 };
    const record = { session: { messages: [msg("assistant", "Files read in full (43 + 182 + 297 = 522 lines).")] } };
    expect(runAgentTail(record as any, activity)).toBe("Files read in full (43 + 182 + 297 = 522 lines).");
  });

  it("the agent log's note line shows the latest line, not the first", () => {
    const record = {
      id: "a1", alias: "alpha", handle: "alpha", type: "general-purpose", description: "task",
      startedAt: 1_000, toolUses: 1, status: "running",
    };
    const activity: AgentActivity = {
      activeTools: new Map(), toolUses: 1,
      responseText: "Opening line.\n\nLatest line after more work.",
      turnCount: 1,
    };
    const calls: unknown[] = [];
    const host = {
      theme: { fg: (_c: string, s: string) => s },
      focusedRecord: () => record,
      deps: { agentActivity: new Map([["a1", activity]]), showCost: false },
      logScroll: 0,
      setLogScroll: () => {},
      setLogReadout: () => { calls.push("readout"); },
    };
    const rows = buildAgentLogLines(80, 20, host as any)
      .map((r: any) => (Array.isArray(r) ? r.map((s: any) => s.text).join("") : ""));
    expect(rows.join("\n")).toContain("note   Latest line after more work.");
    expect(rows.join("\n")).not.toContain("note   Opening line.");
  });

  it("the agent log's note line skips a trailing JSON brace", () => {
    const record = {
      id: "a2", alias: "beta", handle: "beta", type: "general-purpose", description: "task",
      startedAt: 1_000, toolUses: 0, status: "completed", completedAt: 2_000,
    };
    const activity: AgentActivity = {
      activeTools: new Map(), toolUses: 0,
      responseText: "{\n  \"summary\": \"all green\"\n}",
      turnCount: 1,
    };
    const host = {
      theme: { fg: (_c: string, s: string) => s },
      focusedRecord: () => record,
      deps: { agentActivity: new Map([["a2", activity]]), showCost: false },
      logScroll: 0,
      setLogScroll: () => {},
      setLogReadout: () => {},
    };
    const rows = buildAgentLogLines(80, 20, host as any)
      .map((r: any) => (Array.isArray(r) ? r.map((s: any) => s.text).join("") : ""));
    expect(rows.join("\n")).toContain("note   \"summary\": \"all green\"");
    expect(rows.join("\n")).not.toContain("note   }");
  });
});

describe("runAgentLive", () => {
  it("returns turns and the tail only — the token total comes off the entry (#453)", () => {
    // The row already prints `entry.tokens`, which the runtime keeps current
    // from the host's live reports. Returning the record's lifetime total here
    // as well printed the same figure twice, and ignored a resumed row's
    // baseline once the entries started carrying one.
    const activity: AgentActivity = {
      activeTools: new Map(),
      toolUses: 3,
      responseText: "working",
      turnCount: 3,
    };
    const record = {
      id: "a1",
      lifetimeUsage: { input: 900, output: 40, cacheWrite: 0 },
      toolUses: 3,
    };
    const host = {
      deps: { manager: { listAgents: () => [record] }, agentActivity: new Map([["a1", activity]]) },
    };
    const live = runAgentLive(
      host as any,
      { type: "workflow_agent", index: 0, label: "w", state: "start", recordId: "a1", tokens: 12 },
      "running",
    );

    expect(live).toEqual({ turns: 3, tail: "working" });
    expect(Object.keys(live!)).toEqual(["turns", "tail"]);
  });

  it("resolves the record from the render's snapshot map instead of listing agents per row", () => {
    const listAgents = vi.fn(() => {
      throw new Error("listAgents must not be called when a snapshot map is passed");
    });
    const host = {
      deps: { manager: { listAgents }, agentActivity: new Map<string, AgentActivity>() },
    };
    const records = new Map<string, any>([["a1", { id: "a1", session: { messages: [] } }]]);
    const live = runAgentLive(
      host as any,
      { type: "workflow_agent", index: 0, label: "w", state: "start", recordId: "a1" },
      "running",
      records,
    );

    expect(listAgents).not.toHaveBeenCalled();
    expect(live?.tail).toBe("thinking…");
  });
});

describe("buildActivityLines", () => {
  it("orders mixed entries transitively and marks the selected row", () => {
    const th = { fg: (_c: string, s: string) => s, bold: (s: string) => s };
    const agent = (id: string, status: string, startedAt: number) => ({
      kind: "agent" as const,
      record: { id, alias: id, type: "general-purpose", description: id, status, startedAt } as any,
    });
    const items = [
      {
        kind: "workflow" as const,
        workflow: { id: "wf1", name: "run", status: "running", doneCount: 0, totalCount: 1, startedAt: 5, tokens: 0 },
      },
      agent("done", "completed", 1),
      agent("busy", "running", 3),
    ];

    const rows = buildActivityLines(10, items, new Map(), th, "done")
      .map(row => row.cells.map(cell => cell.text).join(""));

    // Agents before workflows, then active before settled, then start time.
    expect(rows[0]).toContain("busy");
    expect(rows[1]).toContain("done");
    expect(rows[2]).toContain("workflow run");
    expect(rows[0].startsWith("  ")).toBe(true);
    expect(rows[1].startsWith("❯ ")).toBe(true);
  });
});

/**
 * context-files-wiring.test.ts — a subagent receives the main session's context
 * files through the real lifecycle handlers and the real `Agent` tool: what pi
 * discovers from the session's cwd at `session_start`, then what the session
 * loaded, from `before_agent_start`.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.js", async () => {
  const actual = await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js");
  return { ...actual, runAgent: vi.fn() };
});

import { runAgent } from "../src/agent-runner.js";
import subagentsExtension from "../src/index.js";
import { type BootedPi, ctx, type Hermetic, hermeticDir, makePi } from "./helpers/boot-extension.js";

const MANAGER_KEY = Symbol.for("pi-subagents:manager");

let hermetic: Hermetic | undefined;
let booted: BootedPi | undefined;
let extraDir: string | undefined;

afterEach(async () => {
  await booted?.lifecycle.get("session_shutdown")?.();
  delete (globalThis as any)[MANAGER_KEY];
  booted = undefined;
  hermetic?.restore();
  hermetic = undefined;
  if (extraDir) rmSync(extraDir, { recursive: true, force: true });
  extraDir = undefined;
  vi.restoreAllMocks();
});

describe("the main session's context files reach its subagents", () => {
  async function boot(sessionCwd: string) {
    booted = makePi();
    subagentsExtension(booted.pi);
    vi.mocked(runAgent).mockResolvedValue({
      responseText: "done",
      session: { dispose: vi.fn() } as any,
      aborted: false,
      steered: false,
    });
    const context = ctx({ cwd: sessionCwd });
    await booted.lifecycle.get("session_start")({ type: "session_start", reason: "startup" }, context);
    const spawn = async () => {
      await booted!.tools.get("Agent").execute(
        "tc",
        { prompt: "go", description: "Check the parser", subagent_type: "general-purpose" },
        undefined,
        undefined,
        context,
      );
      return vi.mocked(runAgent).mock.lastCall?.[3].contextFiles?.map((f: { content: string }) => f.content);
    };
    return { lifecycle: booted.lifecycle, spawn, context };
  }

  it("passes pi's discovery until the first prompt, then the list from the latest prompt", async () => {
    hermetic = hermeticDir({ settings: { schedulingEnabled: false } });
    // The session's directory, not the process's: a host such as pi-web runs
    // sessions in a directory other than its own cwd.
    const sessionDir = mkdtempSync(join(tmpdir(), "pi-ctxfiles-session-"));
    extraDir = sessionDir;
    writeFileSync(join(process.env.PI_CODING_AGENT_DIR!, "AGENTS.md"), "GLOBAL");
    writeFileSync(join(sessionDir, "AGENTS.md"), "PROJECT");
    writeFileSync(join(hermetic.dir, "AGENTS.md"), "PROCESS CWD");
    const { lifecycle, spawn, context } = await boot(sessionDir);
    const files = [{ path: "/p/AGENTS.md", content: "RULE" }];

    expect(await spawn()).toEqual(["GLOBAL", "PROJECT"]);

    await lifecycle.get("before_agent_start")?.(
      { type: "before_agent_start", prompt: "next", systemPromptOptions: { contextFiles: files } },
      context,
    );
    expect(await spawn()).toEqual(["RULE"]);

    // A new session drops the previous one's list and discovers again.
    await lifecycle.get("session_start")?.({ type: "session_start", reason: "resume" }, context);
    expect(await spawn()).toEqual(["GLOBAL", "PROJECT"]);
  });

  it.each(["--no-context-files", "-nc"])("discovers none when pi was started with %s", async (flag) => {
    hermetic = hermeticDir({ settings: { schedulingEnabled: false } });
    writeFileSync(join(hermetic.dir, "AGENTS.md"), "PROJECT");
    process.argv.push(flag);
    try {
      const { spawn } = await boot(hermetic.dir);
      expect(await spawn()).toEqual([]);
    } finally {
      process.argv.pop();
    }
  });
});

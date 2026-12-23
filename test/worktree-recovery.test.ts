import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { WorktreeCoordinator } from "../src/manager/worktree-coordinator.js";
import type { AgentRecord } from "../src/types.js";
import { cleanupWorktree, createWorktree, pruneWorktrees } from "../src/worktree.js";

vi.mock("../src/worktree.js", () => ({
  cleanupWorktree: vi.fn(),
  createWorktree: vi.fn(),
  isWorktreeIsolationEnabled: vi.fn(() => true),
  pruneWorktrees: vi.fn(),
}));

it("shows the recovery path when preservation kept files without a branch", async () => {
  vi.mocked(cleanupWorktree).mockResolvedValue({ hasChanges: true, path: "/retained/agent" });
  const record = {
    description: "fix",
    result: "Agent finished.",
    worktree: { path: "/retained/agent", workPath: "/retained/agent", branch: "pi-agent-test", baseSha: "base" },
  } as AgentRecord;
  await new WorktreeCoordinator().cleanup({} as ExtensionAPI, "/repo", record, {});
  expect(record.result).toContain("Agent finished.");
  expect(record.result).toContain("Automatic preservation failed");
  expect(record.result).toContain("/retained/agent");
  expect(record.result).not.toContain("Changes saved to branch");
});

it("prunes only the recorded repos, deduped, and returns the promises", async () => {
  vi.mocked(createWorktree).mockResolvedValue({
    path: "/wt/copy",
    branch: "pi-agent-x",
    baseSha: "base",
    workPath: "/wt/copy",
  });
  vi.mocked(pruneWorktrees).mockClear().mockResolvedValue(undefined);
  const coordinator = new WorktreeCoordinator();
  await coordinator.setup({} as ExtensionAPI, "/repo-a", "one");
  await coordinator.setup({} as ExtensionAPI, "/repo-a", "two");
  await coordinator.setup({} as ExtensionAPI, "/repo-b", "three");

  vi.mocked(pruneWorktrees).mockClear();
  const pi = {} as ExtensionAPI;
  const pending = coordinator.pruneAll(pi);
  expect(pending).toHaveLength(2);
  expect(typeof pending[0]?.then).toBe("function");
  await Promise.all(pending);
  expect(vi.mocked(pruneWorktrees).mock.calls).toEqual([
    [pi, "/repo-a"],
    [pi, "/repo-b"],
  ]);
});

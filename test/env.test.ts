import { execSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { detectEnv } from "../src/env.js";

/** Minimal mock of pi.exec() that shells out via child_process. */
function mockPi(): ExtensionAPI {
  return {
    exec: async (command: string, args: string[], options?: { cwd?: string; timeout?: number }) => {
      try {
        const stdout = execSync(`${command} ${args.join(" ")}`, {
          cwd: options?.cwd,
          encoding: "utf-8",
          stdio: ["pipe", "pipe", "pipe"],
          timeout: options?.timeout,
        });
        return { stdout, stderr: "", code: 0, killed: false };
      } catch (err: any) {
        return { stdout: "", stderr: err.stderr ?? "", code: err.status ?? 1, killed: false };
      }
    },
  } as unknown as ExtensionAPI;
}

describe("detectEnv", () => {
  it("detects git repo in current project", async () => {
    const env = await detectEnv(mockPi(), process.cwd());
    expect(env.isGitRepo).toBe(true);
    expect(env.platform).toBe(process.platform);
  });

  it("returns branch name when on a branch", async () => {
    // Create a temp repo on a known branch to test branch detection
    const tmpDir = mkdtempSync(join(tmpdir(), "pi-env-branch-"));
    try {
      execSync("git init && git config user.email test@test.com && git config user.name Test && git checkout -b test-branch && git commit --allow-empty -m init", {
        cwd: tmpDir, stdio: "pipe",
      });
      const env = await detectEnv(mockPi(), tmpDir);
      expect(env.isGitRepo).toBe(true);
      expect(env.branch).toBe("test-branch");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("detects non-git directory", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "pi-env-test-"));
    try {
      const env = await detectEnv(mockPi(), tmpDir);
      expect(env.isGitRepo).toBe(false);
      expect(env.branch).toBe("");
      expect(env.platform).toBe(process.platform);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("memoizes git detection per cwd and the branch for a short TTL", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "pi-env-cache-"));
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    try {
      execSync("git init && git config user.email test@test.com && git config user.name Test && git checkout -b first-branch && git commit --allow-empty -m init", {
        cwd: tmpDir,
        stdio: "pipe",
      });
      const exec = vi.fn(mockPi().exec);
      const pi = { exec } as unknown as ExtensionAPI;

      const first = await detectEnv(pi, tmpDir);
      expect(first).toMatchObject({ isGitRepo: true, branch: "first-branch" });
      expect(exec).toHaveBeenCalledTimes(2);

      clock.mockReturnValue(1_000_000 + 29_000);
      const cached = await detectEnv(pi, tmpDir);
      expect(cached.branch).toBe("first-branch");
      expect(exec).toHaveBeenCalledTimes(2);

      execSync("git checkout -q -b second-branch", { cwd: tmpDir, stdio: "pipe" });
      clock.mockReturnValue(1_000_000 + 39_000);
      const refreshed = await detectEnv(pi, tmpDir);
      expect(refreshed.branch).toBe("second-branch");
      // Only the branch re-ran; repo detection stays cached for the process.
      expect(exec).toHaveBeenCalledTimes(3);
    } finally {
      clock.mockRestore();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

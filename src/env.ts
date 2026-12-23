/**
 * env.ts — Detect environment info (git, platform) for subagent system prompts.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { EnvInfo } from "./types.js";

/** How long a detected branch is trusted before a checkout on that cwd is noticed. */
const GIT_BRANCH_TTL_MS = 30_000;

const gitRepoCache = new Map<string, Promise<boolean>>();
const branchCache = new Map<string, { branch: Promise<string>; checkedAt: number }>();

async function detectGitRepo(pi: ExtensionAPI, cwd: string): Promise<boolean> {
  try {
    const result = await pi.exec("git", ["rev-parse", "--is-inside-work-tree"], { cwd, timeout: 5000 });
    return result.code === 0 && result.stdout.trim() === "true";
  } catch {
    // Not a git repo or git not installed
    return false;
  }
}

async function detectBranch(pi: ExtensionAPI, cwd: string): Promise<string> {
  try {
    const result = await pi.exec("git", ["branch", "--show-current"], { cwd, timeout: 5000 });
    return result.code === 0 ? result.stdout.trim() : "unknown";
  } catch {
    return "unknown";
  }
}

function cachedGitRepo(pi: ExtensionAPI, cwd: string): Promise<boolean> {
  let pending = gitRepoCache.get(cwd);
  if (!pending) {
    pending = detectGitRepo(pi, cwd);
    gitRepoCache.set(cwd, pending);
  }
  return pending;
}

function cachedBranch(pi: ExtensionAPI, cwd: string): Promise<string> {
  const now = Date.now();
  const cached = branchCache.get(cwd);
  if (cached && now - cached.checkedAt < GIT_BRANCH_TTL_MS) return cached.branch;
  const pending = detectBranch(pi, cwd);
  branchCache.set(cwd, { branch: pending, checkedAt: now });
  return pending;
}

export async function detectEnv(pi: ExtensionAPI, cwd: string): Promise<EnvInfo> {
  const isGitRepo = await cachedGitRepo(pi, cwd);
  const branch = isGitRepo ? await cachedBranch(pi, cwd) : "";
  return {
    isGitRepo,
    branch,
    platform: process.platform,
  };
}

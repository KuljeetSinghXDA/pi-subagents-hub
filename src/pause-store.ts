/**
 * pause-store.ts — File-backed manifest of agents paused for a cross-restart /continue.
 *
 * `/pause` parks every active top-level agent and writes the ones with a
 * persisted session to `<cwd>/.pi/subagent-pauses/<sessionId>.json`. The
 * in-memory records die with the process, but this manifest survives it:
 * after the session is loaded again, `/continue` reads the entries back and
 * revives each conversation from its session file — the same
 * `resumeSessionFile` path `/agents revive` and `@handle` use.
 *
 * A row carries either the agent's session file — `/continue` reopens that
 * conversation — or a `respawn` recipe (the prompt and the invocation fields
 * the live record held when it was parked), for an agent paused with nothing
 * on disk (`persist_session: false`, or paused out of the queue). A respawn is
 * a fresh run of the original task: the earlier transcript, tool state and
 * usage history are gone. `/pause` reports that split.
 *
 * A row may also list a settled-but-unconsumed result `/pause` captured. Such
 * a row carries the outcome its run settled with (`status`, plus `error` for
 * an errored run) so a delivery after a restart reports the real status; both
 * fields are additive within manifest version 3 — absent means `completed`.
 *
 * Concurrency: writes are whole-file snapshots via temp+rename, and every
 * access re-reads from disk. Cross-restart main-turn continuation uses the
 * separate MainTurnLock file beside this manifest; exclusive file creation is
 * its atomic decision point. A dead owner is reclaimed only after its PID is
 * confirmed absent, and unreadable lock records fail closed with their path.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AgentRecord, EffectiveThinkingLevel, SubagentType } from "./types.js";

/**
 * Minimal recipe for re-running an agent parked without a persisted session.
 * Best-effort by construction: only what the live record held at pause time.
 */
export interface PausedRespawnSpec {
  /** The prompt the original run was started with, verbatim. */
  prompt: string;
  /** Canonical `provider/modelId` as the run's session reported it. */
  model?: string;
  /** The level in effect, `"off"` included — it is a level, not an absence. */
  thinking?: EffectiveThinkingLevel;
  maxTurns?: number;
  isolated?: boolean;
  inheritContext?: boolean;
}

/**
 * The outcomes a captured settled result can be listed under — the settled,
 * unconsumed statuses `/pause` captures (`isCapturableResult`). `Extract` keeps
 * a rename in `AgentRecord["status"]` a type error instead of silent drift.
 */
export type CapturedResultStatus = Extract<AgentRecord["status"], "completed" | "steered" | "error">;

/** One manifest row: enough to reopen the conversation and reclaim its names. */
export interface PausedAgentEntry {
  /** The original record id — lets `/continue` prefer a still-live record. */
  id: string;
  type: SubagentType;
  handle?: string;
  alias?: string;
  description: string;
  /** Present when the run has a persisted session: `/continue` revives it. */
  sessionFile?: string;
  /** Present when it has none: `/continue` re-runs it from scratch. Never both. */
  respawn?: PausedRespawnSpec;
  /** ISO timestamp of when the pause landed (kept across re-syncs). */
  pausedAt: string;
  /** Set for nested background children parked alongside their parent agent. */
  parentAgentId?: string;
  depth?: number;
  maxSubagentDepth?: number;
  rootSessionId?: string;
  /**
   * The outcome the captured run settled with. Additive within manifest
   * version 3 — absent on rows written before this field existed and on rows
   * for parked (not settled) runs, where a reader must fall back to
   * `completed`. `version` is written but never branched on, so no bump.
   */
  status?: CapturedResultStatus;
  /**
   * The failure text of an errored run, so delivery renders `Error: <msg>`
   * instead of `Error: unknown`. Only set when `status === "error"`.
   */
  error?: string;
}

/**
 * The parked main-agent turn. The pending calls themselves live in the
 * transcript; `pendingTools` is only their count.
 */
export interface PausedMainTurn {
  parked: boolean;
  pendingTools: number;
  /** Multi-window guard for the non-idempotent shadow continuation. */
  claim: { pid: number; at: string };
  pausedAt: string;
}

/**
 * One parked workflow run. `/pause` stops a run at its next settle boundary
 * and records this row; `/continue` re-runs the script through the
 * journal-resume path, so the longest unchanged prefix replays cheaply.
 */
export interface PausedWorkflowEntry {
  /** The parked run id; becomes `resumedFrom` on the restart. */
  id: string;
  /** The settled-call journal to replay. */
  journalPath: string;
  /** The exact source the run was started from — temp dirs get swept. */
  script: string;
  /** Verbatim `args`: prompts are derived from them, so replay keys need them. */
  args?: unknown;
  /** So the restarted run's notification correlates with the original call. */
  toolCallId?: string;
  pausedAt: string;
}

/** Manifest v3: the paused-agent rows, a parked main turn, and parked runs. */
export interface PauseStoreData {
  version: 3;
  entries: PausedAgentEntry[];
  mainTurn?: PausedMainTurn;
  workflows?: PausedWorkflowEntry[];
}

/** The canonical manifest directory for a cwd: `<cwd>/.pi/subagent-pauses`. */
export function pauseStoreDir(cwd: string): string {
  return join(cwd, ".pi", "subagent-pauses");
}

/** Resolve the canonical storage path for a session-scoped pause manifest. */
export function resolvePauseStorePath(cwd: string, sessionId: string): string {
  return join(pauseStoreDir(cwd), `${sessionId}.json`);
}

/**
 * Delete manifests in `dir` whose owning pi session no longer exists.
 *
 * A manifest is keyed by session id (`<sessionId>.json`); once that session
 * is deleted the park can never be continued, and nothing else ever removes
 * the file.
 *
 * LIMITATION — `sessionExists(id) === false` is taken as proof of death, so a
 * false negative deletes a live park. The predicate must therefore be able to
 * see every session an id could belong to; the wiring passes a closure over
 * the current session id (checked directly, no lookup) plus
 * `SessionManager.findById(cwd, id, sessionDir)` inside the resolved session
 * directory, and it skips the sweep entirely when that directory is unknown.
 * An id whose session lives elsewhere (a different session dir, another
 * machine) cannot be proven alive here and would be swept, which is why the
 * caller must gate on a resolvable session dir rather than pass `() => false`
 * as a fallback. `sessionExists` must also be total (a throw would abort the
 * sweep).
 *
 * Whole `.json` manifests are considered; when a manifest is removed,
 * its `.continue-lock*` sidecars are removed with it. Other names (including
 * `.json.tmp` snapshots) are left alone, and manifest contents are never
 * parsed — a corrupt file for a gone session is still garbage. Best effort throughout:
 * an unreadable directory yields [], and a file that cannot be unlinked is
 * simply left behind. Only the canonical `pauseStoreDir(cwd)` is swept;
 * manifests that exist solely under a parent cwd (the
 * `resolvePauseManifestPath` fallback) are out of scope.
 *
 * Returns the removed session ids.
 */
export function sweepOrphanPauseManifests(
  dir: string,
  sessionExists: (sessionId: string) => boolean,
): string[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }

  const removed: string[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const id = name.slice(0, -5);
    if (id === "") continue;
    if (sessionExists(id)) continue;
    // Clear sidecars before the manifest. If the process stops midway, the
    // manifest remains and the next session_start can retry the cleanup.
    const sidecarPrefix = `${name}.continue-lock`;
    let sidecarsClean = true;
    for (const sidecar of names) {
      if (!sidecar.startsWith(sidecarPrefix)) continue;
      try {
        unlinkSync(join(dir, sidecar));
      } catch {
        sidecarsClean = false;
      }
    }
    if (!sidecarsClean) continue;

    try {
      unlinkSync(join(dir, name));
      removed.push(id);
    } catch {
      /* a directory named `<id>.json`, or an unwritable entry — leave it */
    }
  }
  return removed;
}

/** How many parent directories the fallback lookup walks before giving up. */
const MAX_PARENT_LEVELS = 6;

/**
 * Resolve the manifest for a session the way `/continue` needs it: the
 * canonical `<cwd>/.pi/subagent-pauses/<sessionId>.json` when it is there,
 * otherwise the same relative path under a parent directory — the restart
 * flow hits this when the session header recorded the workspace root as cwd
 * but the live `ctx.cwd` is a subdirectory. Falls back to the canonical path
 * when no manifest exists anywhere (callers check existence).
 */
export function resolvePauseManifestPath(cwd: string, sessionId: string): string {
  const canonical = resolvePauseStorePath(cwd, sessionId);
  if (existsSync(canonical)) return canonical;

  let dir = cwd;
  for (let level = 0; level < MAX_PARENT_LEVELS; level++) {
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
    const candidate = resolvePauseStorePath(dir, sessionId);
    if (existsSync(candidate)) return candidate;
  }
  return canonical;
}

/** What the manifest holds, as {@link PauseStore.snapshot} returns it. */
export interface PauseStoreSnapshot {
  entries: PausedAgentEntry[];
  mainTurn?: PausedMainTurn;
  workflows: PausedWorkflowEntry[];
}

export class PauseStore {
  private filePath: string;
  /** The file's text as last read or written, so an unchanged rewrite can be skipped. */
  private raw: string | undefined;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  /**
   * The whole manifest in one read. Prefer this over several accessors in a
   * row: each accessor re-reads and re-parses the file.
   */
  snapshot(): PauseStoreSnapshot {
    return this.read();
  }

  /** Read the manifest's agent rows from disk. Silent on parse errors — next write rewrites. */
  list(): PausedAgentEntry[] {
    return this.read().entries;
  }

  /** The parked main turn, if one was recorded. */
  getMainTurn(): PausedMainTurn | undefined {
    return this.read().mainTurn;
  }

  /** The parked workflow runs, in parking order. */
  listWorkflows(): PausedWorkflowEntry[] {
    return this.read().workflows;
  }

  /**
   * Record (or clear, with `undefined`) the parked main turn without touching
   * the entry or workflow rows. Clearing with nothing else left removes the
   * file.
   */
  setMainTurn(turn: PausedMainTurn | undefined): void {
    this.mutate((current) => ({ ...current, mainTurn: turn }));
  }

  /**
   * Replace the entry rows. A main turn and any parked workflow runs already on
   * disk survive (the settle/quit funnel rewrites the entries while the parked
   * turn waits for `/continue`); an empty list with nothing else left clears the
   * file.
   */
  replace(entries: PausedAgentEntry[]): void {
    this.mutate((current) => ({ ...current, entries }));
  }

  /**
   * Replace the parked workflow rows, preserving the entry rows and the parked
   * main turn — the mirror of {@link replace} for the workflow collection.
   */
  replaceWorkflows(workflows: PausedWorkflowEntry[]): void {
    this.mutate((current) => ({ ...current, workflows }));
  }

  /**
   * Replace both the agent and workflow rows atomically, preserving the parked
   * main turn. Clears the file when all three are empty.
   */
  replaceBoth(entries: PausedAgentEntry[], workflows: PausedWorkflowEntry[]): void {
    this.mutate((current) => ({ ...current, entries, workflows }));
  }

  /**
   * Read, apply one change, and write back — the shape every mutator shares.
   * Nothing left clears the file; a snapshot that serializes to the text already
   * on disk is not rewritten, which is what keeps the per-settle manifest sync
   * from touching the file when no pause state changed.
   */
  private mutate(change: (current: PauseStoreSnapshot) => PauseStoreSnapshot): void {
    const next = change(this.read());
    if (next.entries.length === 0 && next.workflows.length === 0 && !next.mainTurn) {
      this.clear();
      return;
    }
    this.write(next.entries, next.mainTurn, next.workflows);
  }

  /** Read rows and main turn tolerantly: v1/v2 files, garbage and all. */
  private read(): PauseStoreSnapshot {
    if (!existsSync(this.filePath)) {
      this.raw = undefined;
      return { entries: [], workflows: [] };
    }
    try {
      const text = readFileSync(this.filePath, "utf-8");
      const data: Partial<PauseStoreData> = JSON.parse(text);
      this.raw = text;
      return {
        entries: data.entries ?? [],
        mainTurn: data.mainTurn,
        workflows: Array.isArray(data.workflows) ? data.workflows : [],
      };
    } catch {
      return { entries: [], workflows: [] };
    }
  }

  /** Whole-file snapshot via temp+rename. */
  private write(
    entries: PausedAgentEntry[],
    mainTurn: PausedMainTurn | undefined,
    workflows: PausedWorkflowEntry[],
  ): void {
    const data: PauseStoreData = {
      version: 3,
      entries,
      ...(mainTurn ? { mainTurn } : {}),
      ...(workflows.length > 0 ? { workflows } : {}),
    };
    const json = JSON.stringify(data, null, 2);
    if (json === this.raw) return;
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = this.filePath + ".tmp";
    writeFileSync(tmp, json);
    renameSync(tmp, this.filePath);
    this.raw = json;
  }

  /** Delete the backing file. */
  clear(): void {
    this.raw = undefined;
    try {
      unlinkSync(this.filePath);
    } catch {
      /* already gone */
    }
  }
}

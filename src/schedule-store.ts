/**
 * schedule-store.ts — File-backed store for scheduled subagents.
 *
 * Session-scoped: each pi session owns its own schedules at
 * `<cwd>/.pi/subagent-schedules/<sessionId>.json`. `/new` starts a fresh
 * empty store; `/resume` reloads.
 *
 * Concurrency model lifted from pi-chonky-tasks/src/task-store.ts: every
 * mutation acquires a PID-based exclusion lock, re-reads the latest state
 * from disk, applies the change, atomic-writes via temp+rename, releases.
 */

import { randomUUID } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { errorCode, type ProcessSignalProbe, processIsAlive } from "./process.js";
import type { ScheduledSubagent, ScheduleStoreData } from "./types.js";

/**
 * Attempts at the create/stale-reclaim race. A live holder is reported on the
 * first observation rather than retried; the loop only covers a stale lock
 * being rotated by a competing contender between our read and our takeover.
 */
const LOCK_MAX_ATTEMPTS = 10;


/** Read the holder PID, or undefined when the lock vanished before we read it. */
function readLockPid(lockPath: string): number | undefined {
  let raw: string;
  try {
    raw = readFileSync(lockPath, "utf-8");
  } catch (e) {
    if (errorCode(e) === "ENOENT") return undefined;
    // unreadable lock: never unlink what we cant prove stale
    throw new Error(`Schedule store lock is unreadable: ${lockPath}`);
  }
  const pid = parseInt(raw, 10);
  // empty/garbage content is the create-write race window, not staleness
  if (!Number.isInteger(pid)) {
    throw new Error(`Schedule store lock has no valid PID: ${lockPath}`);
  }
  return pid;
}

/**
 * Remove a stale lock without unlinking a fresh lock another process created
 * after we judged it dead. Renaming to a unique claim is atomic — only one
 * contender can move a given lock file — and re-reading the claimed file
 * catches the one race a rename cannot prevent: the stale lock was replaced by
 * a live one between our read and the rename. A displaced fresh lock is put
 * back via link (which never overwrites) before the claim is dropped.
 */
function reclaimStaleLock(lockPath: string, stalePid: number): void {
  const claimPath = `${lockPath}.stale.${randomUUID()}`;
  try {
    renameSync(lockPath, claimPath);
  } catch {
    return; // another contender already moved it; the caller retries acquisition
  }
  let pid: number | undefined;
  try {
    pid = parseInt(readFileSync(claimPath, "utf-8"), 10);
  } catch {
    pid = undefined;
  }
  if (pid === stalePid) {
    try { unlinkSync(claimPath); } catch { /* ignore */ }
    return;
  }
  try {
    linkSync(claimPath, lockPath);
  } catch {
    // The path was claimed again in the meantime; the caller retries.
  }
  try { unlinkSync(claimPath); } catch { /* ignore */ }
}

function acquireLock(lockPath: string, probe?: ProcessSignalProbe): void {
  for (let attempt = 0; attempt < LOCK_MAX_ATTEMPTS; attempt++) {
    try {
      writeFileSync(lockPath, `${process.pid}`, { flag: "wx" });
      return;
    } catch (e: any) {
      if (e.code !== "EEXIST") throw e;
    }
    const pid = readLockPid(lockPath);
    if (pid === undefined) continue;
    // A same-process lock is necessarily stale: withLock() never awaits between
    // acquire and release, so the single-threaded process cannot be mid-mutation.
    if (pid !== process.pid && processIsAlive(pid, probe)) {
      throw new Error(`Schedule store is locked by live process ${pid}: ${lockPath}`);
    }
    reclaimStaleLock(lockPath, pid);
  }
  throw new Error(`Failed to acquire schedule lock: ${lockPath}`);
}

function releaseLock(lockPath: string): void {
  try { unlinkSync(lockPath); } catch { /* ignore */ }
}

/** Resolve the storage path for a session-scoped store. */
export function resolveStorePath(cwd: string, sessionId: string): string {
  return join(cwd, ".pi", "subagent-schedules", `${sessionId}.json`);
}

export class ScheduleStore {
  private filePath: string;
  private lockPath: string;
  private jobs = new Map<string, ScheduledSubagent>();
  private readonly probe: ProcessSignalProbe | undefined;

  /** `probe` is a test seam forwarded to `processIsAlive`. */
  constructor(filePath: string, probe?: ProcessSignalProbe) {
    this.filePath = filePath;
    this.lockPath = filePath + ".lock";
    this.probe = probe;
    this.load();
  }

  /** Create the backing directory lazily — only when we're about to persist. */
  private ensureDir(): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
  }

  /** Load from disk into the in-memory cache. Silent on parse errors. */
  private load(): void {
    this.jobs.clear();
    if (!existsSync(this.filePath)) return;
    try {
      const data: ScheduleStoreData = JSON.parse(readFileSync(this.filePath, "utf-8"));
      for (const j of data.jobs ?? []) this.jobs.set(j.id, j);
    } catch { /* corrupt — start fresh, next save rewrites */ }
  }

  /** Atomic write via temp file + rename (POSIX-atomic). */
  private save(): void {
    const data: ScheduleStoreData = { version: 1, jobs: [...this.jobs.values()] };
    const tmp = this.filePath + ".tmp";
    writeFileSync(tmp, JSON.stringify(data, null, 2));
    renameSync(tmp, this.filePath);
  }

  /** Acquire lock → reload → mutate → save → release. */
  private withLock<T>(fn: () => T): T {
    this.ensureDir();
    acquireLock(this.lockPath, this.probe);
    try {
      this.load();
      const result = fn();
      this.save();
      return result;
    } finally {
      releaseLock(this.lockPath);
    }
  }

  /** Read-only — returns a snapshot of the in-memory cache. */
  list(): ScheduledSubagent[] {
    return [...this.jobs.values()];
  }

  /** Read-only check — uses the cache. */
  hasName(name: string): boolean {
    for (const j of this.jobs.values()) {
      if (j.name === name) return true;
    }
    return false;
  }

  get(id: string): ScheduledSubagent | undefined {
    return this.jobs.get(id);
  }

  add(job: ScheduledSubagent): void {
    this.withLock(() => {
      this.jobs.set(job.id, job);
    });
  }

  update(id: string, patch: Partial<ScheduledSubagent>): ScheduledSubagent | undefined {
    // Only skip the reload when neither the cache nor disk can hold the job.
    // Another instance may have added it since this cache was loaded.
    if (!this.jobs.has(id) && !existsSync(this.filePath)) return undefined;
    return this.withLock(() => {
      const existing = this.jobs.get(id);
      if (!existing) return undefined;
      const updated = { ...existing, ...patch };
      this.jobs.set(id, updated);
      return updated;
    });
  }

  remove(id: string): boolean {
    // No-op fast path — see update().
    if (!this.jobs.has(id) && !existsSync(this.filePath)) return false;
    return this.withLock(() => this.jobs.delete(id));
  }
}

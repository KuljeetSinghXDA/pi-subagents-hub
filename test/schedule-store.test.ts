/**
 * schedule-store.test.ts — Persistence + concurrency for ScheduleStore.
 *
 * Mirrors the patterns from pi-chonky-tasks's task-store testing: round-trip
 * load/save, parse-error self-heal, stale-lock recovery.
 */

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveStorePath, ScheduleStore } from "../src/schedule-store.js";
import type { ScheduledSubagent } from "../src/types.js";

function makeJob(overrides: Partial<ScheduledSubagent> = {}): ScheduledSubagent {
  return {
    id: "job-" + Math.random().toString(36).slice(2, 10),
    name: "test-job",
    description: "test",
    schedule: "5m",
    scheduleType: "interval",
    intervalMs: 5 * 60_000,
    subagent_type: "general-purpose",
    prompt: "hello",
    enabled: true,
    createdAt: new Date().toISOString(),
    runCount: 0,
    ...overrides,
  };
}

describe("ScheduleStore", () => {
  let tmp: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "schedule-store-test-"));
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("resolveStorePath produces session-scoped path under .pi/subagent-schedules/", () => {
    const p = resolveStorePath("/repo", "abc123");
    expect(p).toBe(join("/repo", ".pi", "subagent-schedules", "abc123.json"));
  });

  it("starts empty and round-trips a job through add/list", () => {
    const store = new ScheduleStore(join(tmp, "s.json"));
    expect(store.list()).toEqual([]);
    const job = makeJob();
    store.add(job);
    expect(store.list()).toEqual([job]);

    // New instance on same file — verifies persistence
    const fresh = new ScheduleStore(join(tmp, "s.json"));
    expect(fresh.list()).toEqual([job]);
  });

  it("update returns merged record and persists the patch", () => {
    const store = new ScheduleStore(join(tmp, "s.json"));
    const job = makeJob({ name: "before" });
    store.add(job);

    const updated = store.update(job.id, { name: "after", runCount: 3 });
    expect(updated).toMatchObject({ id: job.id, name: "after", runCount: 3 });

    const fresh = new ScheduleStore(join(tmp, "s.json"));
    expect(fresh.list()[0]).toMatchObject({ name: "after", runCount: 3 });
  });

  it("update returns undefined for unknown id and does not create a record", () => {
    const store = new ScheduleStore(join(tmp, "s.json"));
    const r = store.update("nonexistent", { name: "x" });
    expect(r).toBeUndefined();
    expect(store.list()).toEqual([]);
  });

  it("remove returns true on existing job and false on missing", () => {
    const store = new ScheduleStore(join(tmp, "s.json"));
    const job = makeJob();
    store.add(job);
    expect(store.remove(job.id)).toBe(true);
    expect(store.list()).toEqual([]);
    expect(store.remove(job.id)).toBe(false);
  });

  it("hasName reports whether any stored job uses the name", () => {
    const store = new ScheduleStore(join(tmp, "s.json"));
    const job = makeJob({ name: "alpha" });
    store.add(job);
    expect(store.hasName("alpha")).toBe(true);
    expect(store.hasName("beta")).toBe(false);
    store.remove(job.id);
    expect(store.hasName("alpha")).toBe(false);
  });

  it("uses atomic temp+rename — write produces final file, no .tmp leftover", () => {
    const file = join(tmp, "s.json");
    const store = new ScheduleStore(file);
    store.add(makeJob());
    expect(existsSync(file)).toBe(true);
    expect(existsSync(file + ".tmp")).toBe(false);
  });

  it("self-heals from a corrupt JSON file — load silently empties, next save rewrites", () => {
    const file = join(tmp, "s.json");
    writeFileSync(file, "{ this is not valid JSON");
    const store = new ScheduleStore(file);
    expect(store.list()).toEqual([]);

    // Next mutation overwrites the broken file with healthy JSON
    store.add(makeJob({ id: "fresh" }));
    const data = JSON.parse(readFileSync(file, "utf-8"));
    expect(data.version).toBe(1);
    expect(data.jobs).toHaveLength(1);
    expect(data.jobs[0].id).toBe("fresh");
  });

  it("recovers from a stale lock left by a dead process", () => {
    const file = join(tmp, "s.json");
    const lockFile = file + ".lock";
    // Simulate a stale lock file containing a non-existent PID.
    // PID 999_999_999 is virtually never a live process — kill -0 returns ESRCH.
    writeFileSync(lockFile, "999999999");

    const store = new ScheduleStore(file);
    // The mutation will detect the stale lock, unlink it, and proceed.
    expect(() => store.add(makeJob())).not.toThrow();
    expect(store.list()).toHaveLength(1);
    expect(existsSync(lockFile)).toBe(false);
    // The atomic reclaim moves the stale lock to a unique claim before
    // unlinking; no stale claim file may be left behind.
    expect(readdirSync(tmp)).toEqual(["s.json"]);
  });

  it("releases the lock after a successful mutation so subsequent ones don't deadlock", () => {
    const store = new ScheduleStore(join(tmp, "s.json"));
    const a = makeJob({ id: "a" });
    const b = makeJob({ id: "b" });
    store.add(a);
    store.add(b);  // would hang if the lock from the first add wasn't released
    expect(store.list().map(j => j.id).sort()).toEqual(["a", "b"]);
  });

  it("reclaims a lock held by its own PID without blocking the event loop", () => {
    const file = join(tmp, "s.json");
    const lockFile = file + ".lock";
    // A same-process lock is necessarily stale: withLock() never awaits
    // between acquire and release, so the single-threaded process cannot be
    // mid-mutation while another call tries to acquire.
    writeFileSync(lockFile, String(process.pid));

    const store = new ScheduleStore(file);
    const started = performance.now();
    store.add(makeJob());
    // The old synchronous retry loop held the thread for ~5000 ms here.
    expect(performance.now() - started).toBeLessThan(1000);
    expect(store.list()).toHaveLength(1);
  });

  it("fails fast on a lock held by a live foreign process", () => {
    const file = join(tmp, "s.json");
    const lockFile = file + ".lock";
    // A live child stands in for a foreign holder.
    const holder = spawn("sleep", ["30"]);
    writeFileSync(lockFile, String(holder.pid));
    try {
      const store = new ScheduleStore(file);
      expect(() => store.add(makeJob())).toThrow(/locked by live process/);
    } finally {
      holder.kill();
    }
  });

  it("treats a lock held by a live but unsignalable process (EPERM) as live", () => {
    // EPERM means the process exists but this one may not signal it; only ESRCH
    // proves the holder is gone. Stealing an EPERM lock would let two processes
    // mutate the store at once.
    const file = join(tmp, "s.json");
    writeFileSync(file + ".lock", "424242");
    const eperm = Object.assign(new Error("EPERM"), { code: "EPERM" });
    const store = new ScheduleStore(file, () => {
      throw eperm;
    });
    expect(() => store.add(makeJob())).toThrow(/locked by live process 424242/);
    expect(statSync(file + ".lock").isFile()).toBe(true);
  });

  it("fails fast on a lock whose content has no valid PID", () => {
    const file = join(tmp, "s.json");
    writeFileSync(file + ".lock", "");
    const store = new ScheduleStore(file);
    expect(() => store.add(makeJob())).toThrow(/no valid PID/);

    writeFileSync(file + ".lock", "garbage");
    expect(() => store.add(makeJob())).toThrow(/no valid PID/);
  });

  it("fails fast on an unreadable lock without unlinking it", () => {
    const file = join(tmp, "s.json");
    const lockFile = file + ".lock";
    // A directory at the lock path makes readFileSync fail with EISDIR even for
    // root, unlike chmod 0o000, which root bypasses.
    mkdirSync(lockFile);
    try {
      const store = new ScheduleStore(file);
      expect(() => store.add(makeJob())).toThrow(/unreadable/);
    } finally {
      // The store must not have unlinked a lock it could not read.
      expect(statSync(lockFile).isDirectory()).toBe(true);
    }
  });

  it("does not create the backing directory until a mutation persists", () => {
    const dir = join(tmp, ".pi", "subagent-schedules");
    const file = join(dir, "sess.json");

    // Constructing + read-only use must not touch the filesystem.
    const store = new ScheduleStore(file);
    expect(store.list()).toEqual([]);
    expect(existsSync(dir)).toBe(false);

    // First mutation lazily creates the directory.
    store.add(makeJob());
    expect(existsSync(dir)).toBe(true);
    expect(existsSync(file)).toBe(true);
  });

  it("no-op update/remove of an unknown id never creates the backing directory", () => {
    const dir = join(tmp, ".pi", "subagent-schedules");
    const file = join(dir, "sess.json");
    const store = new ScheduleStore(file);

    expect(store.update("nonexistent", { name: "x" })).toBeUndefined();
    expect(store.remove("nonexistent")).toBe(false);
    expect(existsSync(dir)).toBe(false);
  });

  it("does not resurrect jobs after another instance removes the backing file", () => {
    const file = join(tmp, "s.json");
    const first = new ScheduleStore(file);
    const removed = makeJob({ id: "removed" });
    first.add(removed);
    const stale = new ScheduleStore(file);
    first.remove(removed.id);
    unlinkSync(file);
    expect(existsSync(file)).toBe(false);

    const added = makeJob({ id: "added" });
    stale.add(added);

    expect(new ScheduleStore(file).list()).toEqual([added]);
    expect(stale.list()).toEqual([added]);
  });

  it("updates a job another instance added after this instance loaded", () => {
    const file = join(tmp, "s.json");
    const stale = new ScheduleStore(file);
    const writer = new ScheduleStore(file);
    const job = makeJob();
    writer.add(job);

    expect(stale.update(job.id, { enabled: false })).toMatchObject({ id: job.id, enabled: false });
    expect(new ScheduleStore(file).get(job.id)?.enabled).toBe(false);
  });

  it("removes a job another instance added after this instance loaded", () => {
    const file = join(tmp, "s.json");
    const stale = new ScheduleStore(file);
    const writer = new ScheduleStore(file);
    const job = makeJob();
    writer.add(job);

    expect(stale.remove(job.id)).toBe(true);
    expect(new ScheduleStore(file).list()).toEqual([]);
  });
});

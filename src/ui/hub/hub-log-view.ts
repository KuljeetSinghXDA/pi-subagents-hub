/**
 * hub-log-view.ts — Run log and agent event log page builders for AgentHub.
 */

import type { AgentRecord } from "../../types.js";
import { getLifetimeCost, getLifetimeTotal } from "../../usage.js";
import {
  displayState,
  flattenRunAgents,
  runStatusWord,
  type WorkflowAgentEntry,
  type WorkflowDisplayState,
} from "../../workflow/progress.js";
import { describeActivity, formatCost } from "../agent-widget.js";

import { clampLine, type WorkflowCardLine } from "../workflow-card.js";
import { runHeaderLines } from "./hub-headers.js";
import { type HubPaneHost, identityPane, runGroups } from "./hub-panes.js";
import {
  lastContentfulLine,
  type PaneRow,
  padLines,
  runGroups as phaseGroupsOf,
  stamp,
} from "./hub-types.js";

export interface HubLogHost extends HubPaneHost {
  logScroll: number;
  setLogScroll(offset: number): void;
  setLogReadout(readout: { lines: number; percent: number } | undefined): void;
  focusedRecord(): AgentRecord | undefined;
  agentIdentity(record: AgentRecord, width: number): WorkflowCardLine[];
}

interface LogWindow {
  start: number;
  end: number;
}

function logWindow(total: number, offset: number, rows: number, host: HubLogHost): LogWindow {
  const max = Math.max(0, total - rows);
  const start = Math.max(0, Math.min(offset, max));
  if (offset > max) host.setLogScroll(start);
  host.setLogReadout({
    lines: total,
    percent: total <= rows ? 100 : Math.round(((start + rows) / total) * 100),
  });
  return { start, end: Math.min(total, start + rows) };
}

export function scrollTail(
  lines: readonly WorkflowCardLine[],
  offset: number,
  rows: number,
  host: HubLogHost,
): WorkflowCardLine[] {
  const { start, end } = logWindow(lines.length, offset, rows, host);
  return lines.slice(start, end);
}

function runStateLine(state: WorkflowDisplayState): boolean {
  return state === "running" || state === "paused" || state === "done"
    || state === "failed" || state === "blocked" || state === "skipped";
}

function runEntryLogLines(
  entry: WorkflowAgentEntry,
  state: WorkflowDisplayState,
  width: number,
  now: number,
): WorkflowCardLine[] {
  const lines: WorkflowCardLine[] = [];
  if (entry.startedAt != null) {
    lines.push(clampLine([{ text: `${stamp(entry.startedAt)} ${entry.label} spawned${entry.phaseTitle ? ` (${entry.phaseTitle})` : ""}`, color: "dim" }], width));
  }
  if (state === "running") {
    lines.push(clampLine([{ text: `${stamp(entry.lastProgressAt ?? now)} ${entry.label} still running`, color: "dim" }], width));
  }
  if (state === "paused") {
    lines.push(clampLine([{ text: `${stamp(entry.lastProgressAt ?? now)} ${entry.label} still running (run paused)`, color: "dim" }], width));
  }
  if (state === "done") {
    const at = entry.startedAt != null && entry.durationMs != null ? entry.startedAt + entry.durationMs : now;
    lines.push(clampLine([{ text: `${stamp(at)} ${entry.label} done${entry.resultPreview ? ` — ${entry.resultPreview}` : ""}`, color: "success" }], width));
  }
  if (state === "failed" || state === "blocked") {
    lines.push(clampLine([{ text: `${stamp(entry.lastProgressAt ?? now)} ${entry.label} failed${entry.error ? ` — ${entry.error}` : ""}`, color: "error" }], width));
  }
  if (state === "skipped") {
    lines.push(clampLine([{ text: `${stamp(entry.lastProgressAt ?? now)} ${entry.label} skipped`, color: "dim" }], width));
  }
  return lines;
}

export function buildRunLogLines(width: number, rows: number, host: HubLogHost): PaneRow[] {
  const run = host.currentRun();
  const source = run ? host.runSource(run.id) : undefined;
  if (!run || !source) return [clampLine([{ text: host.theme.fg("dim", "run detail unavailable") }], width)];
  const active = source.task.status === "running" || source.task.status === "paused";
  const now = Date.now();
  const startedAt = stamp(run.startedAt);
  const entries = flattenRunAgents(phaseGroupsOf(source));
  const states = entries.map(entry => displayState(entry, source.task.status));
  const counts = entries.map((entry, i) => (entry.startedAt != null ? 1 : 0) + (runStateLine(states[i]) ? 1 : 0));
  const footerIndex = 1 + counts.reduce((sum, count) => sum + count, 0);
  const total = footerIndex + (active ? 0 : 1);
  const { start, end } = logWindow(total, host.logScroll, rows, host);
  const lines: WorkflowCardLine[] = [];
  if (start === 0 && end > 0) {
    lines.push(clampLine([{ text: `${startedAt} run start: ${run.totalCount} agent${run.totalCount === 1 ? "" : "s"}`, color: "muted" }], width));
  }
  let base = 1;
  for (let i = 0; i < entries.length; i++) {
    const count = counts[i];
    const entryStart = base;
    base += count;
    if (base <= start) continue;
    if (entryStart >= end) break;
    const entryLines = runEntryLogLines(entries[i], states[i], width, now);
    const from = Math.max(0, start - entryStart);
    const to = Math.min(entryLines.length, end - entryStart);
    lines.push(...entryLines.slice(from, to));
  }
  if (!active && end > footerIndex) {
    lines.push(clampLine([{ text: `${stamp(run.completedAt ?? now)} run ${runStatusWord(run.status)}`, color: "muted" }], width));
  }
  return padLines(lines, rows);
}

export function buildAgentLogLines(width: number, rows: number, host: HubLogHost): PaneRow[] {
  const record = host.focusedRecord();
  if (!record) return [clampLine([{ text: host.theme.fg("dim", "no agent selected") }], width)];
  const activity = host.deps.agentActivity.get(record.id);
  const startedAt = stamp(record.startedAt);
  const now = Date.now();
  const turnCount = Math.max(0, activity?.turnCount ?? 0);
  const trailing: WorkflowCardLine[] = [];
  if (record.toolUses > 0) {
    trailing.push(clampLine([{ text: `${startedAt} tools  ${record.toolUses} call${record.toolUses === 1 ? "" : "s"}`, color: "dim" }], width));
  }
  if (activity?.responseText) {
    trailing.push(clampLine([{ text: `${stamp(now)} note   ${lastContentfulLine(activity.responseText)}`, color: "dim" }], width));
  }
  if (record.status === "running" || record.status === "queued" || record.status === "paused") {
    const doing = activity
      ? describeActivity(
          activity.activeTools,
          activity.responseText,
          activity.lastTool,
          activity.lastActivity === "tool",
        )
      : "thinking…";
    trailing.push(clampLine([{ text: `${stamp(now)} still ${record.status} — ${doing}`, color: "dim" }], width));
  }
  if (record.completedAt != null) {
    const done = record.status === "completed" || record.status === "steered";
    trailing.push(clampLine([{ text: `${stamp(record.completedAt)} ${done ? "done" : record.status}${record.error ? ` — ${record.error}` : ""}`, color: done ? "success" : "error" }], width));
    const tokens = getLifetimeTotal(record.lifetimeUsage);
    const cost = host.deps.showCost ? formatCost(getLifetimeCost(record.lifetimeUsage)) : "";
    trailing.push(clampLine([{ text: `${stamp(record.completedAt)} usage  ${tokens} tokens${cost ? ` · ${cost}` : ""}`, color: "dim" }], width));
  }
  const total = 1 + turnCount + trailing.length;
  const { start, end } = logWindow(total, host.logScroll, rows, host);
  const lines: WorkflowCardLine[] = [];
  for (let i = start; i < end; i++) {
    if (i === 0) {
      lines.push(clampLine([{ text: `${startedAt} spawn  ${record.alias ?? record.handle ?? record.type} · ${record.description}`, color: "muted" }], width));
    } else if (i <= turnCount) {
      lines.push(clampLine([{ text: `${startedAt} turn ${i} start`, color: "dim" }], width));
    } else {
      const line = trailing[i - 1 - turnCount];
      if (line) lines.push(line);
    }
  }
  return padLines(lines, rows);
}

export function buildAgentLogPageLines(width: number, rows: number, host: HubLogHost): PaneRow[] {
  const record = host.focusedRecord();
  if (!record) return [clampLine([{ text: host.theme.fg("dim", "no agent selected") }], width)];
  return identityPane(host.agentIdentity(record, width), buildAgentLogLines(width, host.bodyRows(rows, false), host));
}

export function buildRunLogPageLines(width: number, rows: number, host: HubLogHost): PaneRow[] {
  const run = host.currentRun();
  if (!run) return [clampLine([{ text: host.theme.fg("dim", "run detail unavailable") }], width)];
  const identity = runHeaderLines({ run, groups: runGroups(host, run.id), width, th: host.theme });
  return identityPane(identity, buildRunLogLines(width, host.bodyRows(rows, false), host));
}

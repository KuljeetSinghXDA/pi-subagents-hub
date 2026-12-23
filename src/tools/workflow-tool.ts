import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { defineTool, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import type { AgentManager } from "../agent-manager.js";
import { SUBAGENT_TOOL_NAMES } from "../agent-runner.js";
import type { CompletionOutbox } from "../completion-outbox.js";
import { textResult, WORKFLOW_FILE_FLAG } from "../entry/renderers.js";
import { sessionTaskDir } from "../output-file.js";
import type { PausedWorkflowEntry } from "../pause-store.js";
import type { AgentActivity, AgentWidget } from "../ui/agent-widget.js";
import type { FleetList, FleetWorkflow } from "../ui/fleet-list.js";
import { renderWorkflowCard } from "../ui/workflow-card.js";
import { decideWorkflowCollision } from "../workflow/collisions.js";
import {
  latestWorkflowRunEntries,
  saveWorkflowRun,
  WORKFLOW_ENTRY_TYPE,
  type WorkflowEntryData,
  workflowEntryData,
} from "../workflow/entry.js";
import { createWorkflowHost } from "../workflow/host.js";
import { appendJournal, readJournal, type WorkflowJournalEntry } from "../workflow/journal.js";
import { extractMeta, type WorkflowMeta, workflowCallName } from "../workflow/meta.js";
import { elapsedMs } from "../workflow/progress.js";
import { runWorkflow } from "../workflow/runtime.js";
import { resolveWorkflowScript } from "../workflow/saved.js";
import {
  completeWorkflowTask,
  createWorkflowTask,
  failWorkflowTask,
  formatWorkflowNotification,
  resolveResumeTarget,
  updateWorkflowProgressBatch,
  type WorkflowTask,
  workflowResultText,
  workflowRunId,
} from "../workflow/task.js";
import { workflowToolDescription } from "../workflow/tool-description.js";
import { toWorkflowInfo, workflowArgs, workflowResult } from "../workflow-info.js";
import { buildTypeListText } from "./agent-tool-schema.js";

export interface WorkflowToolDeps {
  pi: ExtensionAPI;
  manager: AgentManager;
  workflowTasks: Map<string, WorkflowTask>;
  widget: AgentWidget;
  fleet: FleetList;
  outbox: CompletionOutbox;
  agentActivity: Map<string, AgentActivity>;
  /** Reload agent files from disk, so a run spawns children from the file as it is now (#483). */
  reloadCustomAgents: () => void;
  /** Track a detached run until it settles, for the headless drain. */
  trackRun?: (run: Promise<void>) => void;
}

export function fleetWorkflows(workflowTasks: Map<string, WorkflowTask>): FleetWorkflow[] {
  return [...workflowTasks.values()].map(task => ({
    id: task.id,
    name: task.meta?.name ?? task.workflowName ?? task.id,
    status: task.status,
    doneCount: task.doneCount,
    totalCount: task.agentCount,
    phase: task.phaseLabel,
    startedAt: task.startTime,
    ...(task.endTime !== undefined ? { completedAt: task.endTime } : {}),
    tokens: task.totalTokens,
  }));
}

export async function runWorkflowTask(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  manager: AgentManager,
  agentActivity: Map<string, AgentActivity>,
  task: WorkflowTask,
  reloadCustomAgents: () => void,
): Promise<void> {
  /**
   * Announce on the bus, and never fail the run for it.
   *
   * A run relaunched by `/continue` after a reload holds the activation it was
   * parked under, and emitting through a stale `pi` throws. The announcement is
   * an observability side channel: losing it costs a mirror one update, while
   * letting it throw would abandon work the run is about to do.
   */
  const announce = (event: string, build: () => unknown): void => {
    try {
      pi.events.emit(event, build());
    } catch {
      /* stale `pi`, or a payload that could not be built */
    }
  };

  announce("subagents:workflow_started", () => ({ ...toWorkflowInfo(task), ...workflowArgs(task) }));
  try {
    // Pick up agent files edited mid-session, as the Agent tool and RPC spawns do
    // (#483). Once per run rather than per child, so a fan-out costs one sweep.
    reloadCustomAgents();
    const result = await runWorkflow({
      script: task.script,
      args: task.args,
      signal: task.abortController.signal,
      host: createWorkflowHost({
        pi,
        ctx,
        manager,
        signal: task.abortController.signal,
        rootSessionId: ctx.sessionManager.getSessionId(),
        workflowId: task.id,
        agentActivity,
      }),
      onProgress: entries => updateWorkflowProgressBatch(task, entries),
      onControl: control => { task.control = control; },
      journal: {
        ...(task.replay !== undefined ? { entries: task.replay } : {}),
        ...(task.journalPath !== undefined
          ? { append: (entry: WorkflowJournalEntry) => appendJournal(task.journalPath!, entry) }
          : {}),
      },
    });
    completeWorkflowTask(task, result);
  } catch (err) {
    failWorkflowTask(task, err instanceof Error ? err.message : String(err));
  } finally {
    // Save the final record for every launch path (tool, /continue relaunch,
    // --subagents-workflow-file), then bracket the run on the bus: a mirror that
    // saw no start would otherwise never learn the run ended. Per-agent detail
    // is pulled (`workflow_get`), not pushed.
    saveWorkflowRun(pi, task);
    announce("subagents:workflow_settled", () => ({ ...toWorkflowInfo(task), ...workflowResult(task) }));
  }
}

export function notifyWorkflowFinished(
  task: WorkflowTask,
  widget: AgentWidget,
  fleet: FleetList,
  outbox: CompletionOutbox,
): void {
  // These touch the captured UI, which throws once the session that owned it
  // was replaced (/new, /reload — #309); the notification still proceeds.
  try {
    widget.update();
    fleet.update();
  } catch {
    /* stale UI: the session these would redraw is gone */
  }
  const now = Date.now();
  const result = workflowResultText(task);
  const message = {
    content: formatWorkflowNotification(task, now, result),
    details: {
      id: task.id,
      description: `Workflow ${task.workflowName ?? task.id}`,
      status: task.status === "completed" ? "completed" as const : task.status === "killed" ? "stopped" as const : "error" as const,
      toolUses: task.totalToolCalls,
      turnCount: 0,
      totalTokens: task.totalTokens,
      durationMs: elapsedMs(task, now),
      error: task.error,
      // The details are what the expanded card reads, so they keep the whole
      // result; `formatWorkflowNotification` keeps its own cap for the model.
      resultPreview: result,
    },
  };
  outbox.add({ ids: [task.id], build: () => message });
}

interface LaunchWorkflowInput {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  manager: AgentManager;
  agentActivity: Map<string, AgentActivity>;
  workflowTasks: Map<string, WorkflowTask>;
  widget: AgentWidget;
  fleet: FleetList;
  outbox: CompletionOutbox;
  reloadCustomAgents: () => void;
  /** A headless parent drains on this promise: it must outlive the tool call. */
  trackRun?: (run: Promise<void>) => void;
  script: string;
  /** Source file to report, when the caller already has one. */
  scriptPath?: string;
  args?: unknown;
  meta: WorkflowMeta;
  toolCallId?: string;
  /** The journal entries and run id to resume from, when relaunching. */
  resume?: { entries: readonly WorkflowJournalEntry[]; from: string };
}

/**
 * Persist a run's script and journal slot, register the task and start it.
 *
 * The one launch sequence: the tool call relaunches a settled run and `/continue`
 * relaunches a parked one share it, so the persisted paths, task options, UI
 * refresh and completion notification cannot drift apart between the two.
 */
function launchWorkflow(input: LaunchWorkflowInput): WorkflowTask {
  const runId = workflowRunId();
  let savedPath: string | undefined;
  let journalPath: string | undefined;
  try {
    const dir = sessionTaskDir(input.ctx.cwd, input.ctx.sessionManager.getSessionId());
    savedPath = join(dir, `${runId}.workflow.js`);
    writeFileSync(savedPath, input.script, "utf-8");
    journalPath = join(dir, `${runId}.workflow.jsonl`);
  } catch (err) {
    savedPath = undefined;
    journalPath = undefined;
    console.warn(`[pi-subagents-hub] could not persist workflow script: ${err instanceof Error ? err.message : String(err)}`);
  }

  const task = createWorkflowTask({
    id: runId,
    script: input.script,
    scriptPath: input.scriptPath ?? savedPath,
    args: input.args,
    meta: input.meta,
    toolCallId: input.toolCallId,
    ...(journalPath !== undefined ? { journalPath } : {}),
    ...(input.resume !== undefined && input.resume.entries.length > 0
      ? { replay: input.resume.entries, resumedFrom: input.resume.from }
      : {}),
  });

  input.workflowTasks.set(runId, task);
  saveWorkflowRun(input.pi, task);
  input.widget.update();
  input.fleet.update();

  const run = runWorkflowTask(
    input.pi,
    input.ctx,
    input.manager,
    input.agentActivity,
    task,
    input.reloadCustomAgents,
  ).then(() => notifyWorkflowFinished(task, input.widget, input.fleet, input.outbox));
  input.trackRun?.(run);
  void run;
  return task;
}

export interface RelaunchWorkflowDeps {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  manager: AgentManager;
  agentActivity: Map<string, AgentActivity>;
  workflowTasks: Map<string, WorkflowTask>;
  widget: AgentWidget;
  fleet: FleetList;
  outbox: CompletionOutbox;
  reloadCustomAgents: () => void;
  /** Track the detached run until it settles, for the headless drain. */
  trackRun?: (run: Promise<void>) => void;
  entry: PausedWorkflowEntry;
}

export async function relaunchWorkflowFromEntry(deps: RelaunchWorkflowDeps): Promise<boolean> {
  const { pi, ctx, manager, agentActivity, workflowTasks, widget, fleet, outbox, reloadCustomAgents, entry } = deps;
  let meta: WorkflowMeta;
  try {
    meta = extractMeta(entry.script).meta;
  } catch (err) {
    console.warn(`[pi-subagents-hub] could not extract meta for workflow ${entry.id}: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }

  const replay = entry.journalPath && existsSync(entry.journalPath)
    ? readJournal(entry.journalPath)
    : undefined;

  launchWorkflow({
    pi,
    ctx,
    manager,
    agentActivity,
    workflowTasks,
    widget,
    fleet,
    outbox,
    reloadCustomAgents,
    ...(deps.trackRun !== undefined ? { trackRun: deps.trackRun } : {}),
    script: entry.script,
    args: entry.args,
    meta,
    toolCallId: entry.toolCallId,
    ...(replay !== undefined ? { resume: { entries: replay, from: entry.id } } : {}),
  });

  return true;
}

export function createWorkflowTool(deps: WorkflowToolDeps) {
  const {
    pi,
    manager,
    workflowTasks,
    widget,
    fleet,
    outbox,
    agentActivity,
    reloadCustomAgents,
    trackRun,
  } = deps;

  const renderToolDescriptionTemplate = (template: string): string => {
    const vars: Record<string, () => string> = {
      typeList: buildTypeListText,
    };
    return template.replace(/\{\{(\w+)\}\}/g, (raw, name: string) => {
      if (vars[name]) return vars[name]();
      console.warn(`[pi-subagents-hub] SubagentWorkflow tool description: unknown placeholder ${raw} left as-is`);
      return raw;
    });
  };

  return defineTool({
    name: SUBAGENT_TOOL_NAMES.WORKFLOW,
    label: "SubagentWorkflow",
    description: renderToolDescriptionTemplate(workflowToolDescription()),
    promptSnippet: "Run a deterministic script that orchestrates many subagents",
    promptGuidelines: [
      "Prefer `pipeline` over `parallel` — a barrier costs wall-clock whenever the stages are unevenly sized.",
      "A workflow runs in the background and notifies you when it finishes — do not poll or sleep waiting for it.",
    ],
    parameters: Type.Object({
      script: Type.Optional(
        Type.String({
          maxLength: 524288,
          description: "Inline workflow source. Must begin with `export const meta = { name, description }`.",
        }),
      ),
      scriptPath: Type.Optional(
        Type.String({
          description:
            "Path to a workflow script file, absolute or relative to the project. Takes precedence over `script` — this is how you re-run an edited workflow.",
        }),
      ),
      name: Type.Optional(
        Type.String({
          description:
            "Name of a saved workflow — `<name>.js` in .pi/workflows/, .agents/workflows/ or the user's agent dir. Lowest precedence: `scriptPath` and `script` both win over it.",
        }),
      ),
      args: Type.Optional(
        Type.Any({
          description: "Exposed to the script as the global `args`, verbatim. Must be JSON-shaped.",
        }),
      ),
      resumeFromRunId: Type.Optional(
        Type.String({
          pattern: "^wf_[a-z0-9-]{6,}$",
          description:
            "Run id of an earlier workflow in this session. Its unchanged leading agent() calls return their recorded results instantly; the first changed or failed call, and everything after it, runs live. Same script and args is usually, but not always, a full cache hit — calls are numbered in the order they arrive, so a pipeline() that interleaves differently the second time misses from that point on.",
        }),
      ),
      title: Type.Optional(
        Type.String({ description: "Ignored — set the workflow title in the script's `meta` block." }),
      ),
      description: Type.Optional(
        Type.String({ description: "Ignored — set the workflow description in the script's `meta` block." }),
      ),
    }),

    renderCall(args, theme) {
      return new Text(
        `${theme.fg("toolTitle", "▸ ")}${theme.bold(theme.fg("toolTitle", "SubagentWorkflow"))}  ${theme.fg("muted", workflowCallName(args))}`,
        0,
        0,
      );
    },

    renderResult(result, _options, theme, renderContext) {
      const text = result.content[0]?.type === "text" ? result.content[0].text : "";
      const taskId = (result.details as { taskId?: string } | undefined)?.taskId;
      const task = taskId !== undefined ? workflowTasks.get(taskId) : undefined;
      if (renderContext.isError || !task) return new Text(text, 0, 0);
      return renderWorkflowCard(
        {
          progress: task.workflowProgress,
          task: {
            status: task.status,
            workflowName: task.workflowName,
            startTime: task.startTime,
            endTime: task.endTime,
            totalPausedMs: task.totalPausedMs,
          },
          meta: task.meta,
          agentCount: task.agentCount,
          totalTokens: task.totalTokens,
        },
        theme,
      );
    },

    execute: async (toolCallId, params, _signal, _onUpdate, ctx) => {
      // Only walk the session branch when a resume was actually asked for.
      const resumeRunId = params.resumeFromRunId?.trim();
      const resumeFrom = resumeRunId !== undefined && resumeRunId !== ""
        ? resolveResumeTarget(
            params.resumeFromRunId,
            workflowTasks,
            // The session's saved records too: a run from before a reload or a
            // restart is no longer in memory, but its journal still is on disk.
            latestWorkflowRunEntries(ctx.sessionManager.getBranch()),
          )
        : undefined;
      if (resumeFrom !== undefined && !resumeFrom.ok) return textResult(resumeFrom.message);

      const resolved = resolveWorkflowScript(
        params.script === undefined && params.scriptPath === undefined && params.name === undefined
          && resumeFrom !== undefined
          ? { scriptPath: resumeFrom.scriptPath }
          : params,
        ctx.cwd,
      );
      if (!resolved.ok) return textResult(resolved.message);

      let meta: WorkflowMeta;
      try {
        meta = extractMeta(resolved.script).meta;
      } catch (err) {
        return textResult(err instanceof Error ? err.message : String(err));
      }

      const replay = resumeFrom !== undefined ? readJournal(resumeFrom.journalPath) : undefined;
      const task = launchWorkflow({
        pi,
        ctx,
        manager,
        agentActivity,
        workflowTasks,
        widget,
        fleet,
        outbox,
        reloadCustomAgents,
        ...(trackRun !== undefined ? { trackRun } : {}),
        script: resolved.script,
        ...(resolved.scriptPath !== undefined ? { scriptPath: resolved.scriptPath } : {}),
        args: params.args,
        meta,
        toolCallId,
        ...(resumeFrom !== undefined && replay !== undefined
          ? { resume: { entries: replay, from: resumeFrom.runId } }
          : {}),
      });

      return {
        content: [{
          type: "text" as const,
          text:
            `Workflow "${meta.name}" started in the background.\n` +
            `Task ID: ${task.id}\n` +
            (task.scriptPath ? `Script: ${task.scriptPath}\n` : "") +
            (task.resumedFrom !== undefined
              ? `Resuming ${task.resumedFrom}: ${task.replay?.length ?? 0} recorded call(s) available to replay.\n`
              : params.resumeFromRunId !== undefined
                ? `Nothing to replay from ${params.resumeFromRunId} — every agent runs live.\n`
                : "") +
            `\nYou will be notified when it finishes — do NOT poll or sleep waiting for it.\n` +
            `To iterate, edit the script file and call SubagentWorkflow again with scriptPath.`,
        }],
        details: { taskId: task.id },
      };
    },
  });
}

export function resolveWorkflowCollisions(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  workflowToolDescription: string,
  deps: {
    isWorkflowsEnabled: () => boolean;
    isWorkflowsPinned: () => boolean;
    setWorkflowsDisabledByCollision: () => void;
    updateUi: () => void;
  },
  state: { collisionsChecked: boolean },
): void {
  if (state.collisionsChecked) return;
  state.collisionsChecked = true;

  const warn = (message: string) => {
    if (ctx.hasUI) ctx.ui.notify(message, "warning");
    else console.warn(`[pi-subagents-hub] ${message}`);
  };

  try {
    if (!deps.isWorkflowsEnabled()) return;

    const verdict = decideWorkflowCollision({
      tools: pi.getAllTools(),
      ownDescription: workflowToolDescription,
      pinned: deps.isWorkflowsPinned(),
    });
    if (verdict.kind === "none") return;
    if (verdict.kind === "report") {
      warn(verdict.message);
      return;
    }

    deps.setWorkflowsDisabledByCollision();
    deps.updateUi();
    warn(verdict.message);

    if (!verdict.withdraw) return;
    const active = pi.getActiveTools();
    if (active.includes(SUBAGENT_TOOL_NAMES.WORKFLOW)) {
      pi.setActiveTools(active.filter(name => name !== SUBAGENT_TOOL_NAMES.WORKFLOW));
    }
  } catch {
    // getAllTools/setActiveTools are unavailable in some hosts
  }
}

export function runWorkflowFlag(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  manager: AgentManager,
  agentActivity: Map<string, AgentActivity>,
  workflowTasks: Map<string, WorkflowTask>,
  widget: AgentWidget,
  fleet: FleetList,
  outbox: CompletionOutbox,
  isWorkflowsEnabled: () => boolean,
  state: { workflowFlagHandled: boolean },
  reloadCustomAgents: () => void,
  trackRun?: (run: Promise<void>) => void,
  isSessionEnded?: () => boolean,
): void {
  if (state.workflowFlagHandled) return;
  const flag = pi.getFlag(WORKFLOW_FILE_FLAG);
  if (flag === undefined || flag === false) return;
  state.workflowFlagHandled = true;

  const report = (message: string, level: "info" | "warning") => {
    if (ctx.hasUI) ctx.ui.notify(message, level);
    else console.warn(`[pi-subagents-hub] ${message}`);
  };

  if (!isWorkflowsEnabled()) {
    report(
      `--${WORKFLOW_FILE_FLAG} ignored: workflows are off. Turn them on in /agents → Settings → Workflows, ` +
        'or set `"workflowsEnabled": true` in .pi/subagents.json.',
      "warning",
    );
    return;
  }

  if (typeof flag !== "string" || flag.trim() === "") {
    report(`--${WORKFLOW_FILE_FLAG} needs a path: --${WORKFLOW_FILE_FLAG}=<path>`, "warning");
    return;
  }

  const path = isAbsolute(flag.trim()) ? flag.trim() : join(ctx.cwd, flag.trim());
  let script: string;
  try {
    script = readFileSync(path, "utf-8");
  } catch (err) {
    report(`Could not read ${path}: ${err instanceof Error ? err.message : String(err)}`, "warning");
    return;
  }

  let meta: WorkflowMeta | undefined;
  try {
    meta = extractMeta(script).meta;
  } catch (err) {
    report(err instanceof Error ? err.message : String(err), "warning");
    return;
  }

  const task = createWorkflowTask({ id: workflowRunId(), script, scriptPath: path, meta });
  workflowTasks.set(task.id, task);
  saveWorkflowRun(pi, task);
  widget.update();
  fleet.update();
  report(`Running workflow ${meta.name}…`, "info");

  // Detached, alongside the session like a user's own turns: session_start is
  // awaited by the host, and a workflow can run for minutes. When it finishes
  // it notifies the model through the same outbox a background SubagentWorkflow
  // uses, so the model can react — under `-p` the headless drain keeps the run
  // open until then.
  const workflowName = meta.name;
  const run = runWorkflowTask(pi, ctx, manager, agentActivity, task, reloadCustomAgents).then(() => {
    // Stopped by session_shutdown: the session is gone, so there is no card to
    // save and no model to tell.
    if (isSessionEnded?.()) return;
    // No tool call to attach a result card to, so the card becomes a session
    // entry (same layout). A run that settles after the session was replaced
    // holds a stale `pi`, which throws on append (#309).
    try {
      pi.appendEntry<WorkflowEntryData>(WORKFLOW_ENTRY_TYPE, workflowEntryData(task));
    } catch (err) {
      console.warn(
        `[pi-subagents-hub] Workflow ${workflowName} finished, but its result card could not be saved: ` +
          (err instanceof Error ? err.message : String(err)),
      );
    }
    if (ctx.mode === "print" || ctx.mode === "json") {
      // -p / JSON: no user turn follows, so the drain delivers this — route it
      // through the outbox the drain consumes.
      notifyWorkflowFinished(task, widget, fleet, outbox);
    } else {
      // Interactive: a user-launched startup workflow is not a reply to
      // anything. Hand its result to the model as context for the next user
      // turn rather than waking an idle session. The redraws sit inside
      // `notifyWorkflowFinished`'s guard on the tool path; here the surfaces
      // are the session's own and get the same protection.
      try {
        widget.update();
        fleet.update();
        const result = workflowResultText(task);
        pi.sendMessage({
          customType: "workflow-result",
          content: formatWorkflowNotification(task, Date.now(), result),
          display: false,
        }, { deliverAs: "nextTurn" });
      } catch { /* stale pi */ }
    }
  });
  trackRun?.(run);
  void run;
}

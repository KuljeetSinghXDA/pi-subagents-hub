/**
 * lost-work.ts — the notice telling the model about background agents and
 * workflow runs the previous session lost (#486).
 *
 * Built at each user prompt (`before_agent_start`), not at session start: a
 * notice waiting in pi's queue would outlive a reload (pi keeps the queue, and
 * the new activation would queue a second one) yet be dropped by a quit. Once
 * it is in the session the next prompt finds nothing left to report. By then
 * the workflow collision check, which can turn workflows off, has run, and an
 * agent resumed in the meantime is live and left out. Nothing is resumed here:
 * the notice says how, and the model decides.
 */
import { existsSync } from "node:fs";
import type { BeforeAgentStartEventResult, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AgentManager } from "../agent-manager.js";
import { findLostAgentEntries, NOTIFICATION_MESSAGE_TYPE, reopenTarget } from "../agent-record-entry.js";
import type { NotificationDetails } from "../types.js";
import { findLostWorkflowRuns } from "../workflow/entry.js";
import { savedRunResumable, type WorkflowTask } from "../workflow/task.js";
import { escapeXml } from "../xml.js";
import { getStatusLabel } from "./renderers.js";

/** Above this many lost agents, one summary replaces the per-agent notices (Claude Code's cap). */
export const LOST_AGENT_NOTICE_LIMIT = 20;

export interface LostWorkDeps {
  manager: Pick<AgentManager, "getRecord">;
  workflowTasks: ReadonlyMap<string, WorkflowTask>;
  isWorkflowsEnabled: () => boolean;
}

/**
 * The notice telling the model about the background agents and workflow runs
 * the previous session lost, as Claude Code does when a session is resumed:
 * one `stopped` task notification each, or one summary per kind above
 * {@link LOST_AGENT_NOTICE_LIMIT}, all in one message. `before_agent_start`
 * sends it with the next user turn rather than waking the session. Once in
 * the session, the notice itself is what keeps a later session quiet
 * (`unnotifiedLatestEntries`). Nothing is resumed here: the notice says how,
 * and the model decides.
 */
export function buildLostWorkNotice(
  ctx: ExtensionContext,
  deps: LostWorkDeps,
): BeforeAgentStartEventResult | undefined {
  const { manager, workflowTasks, isWorkflowsEnabled } = deps;
  const branch = ctx.sessionManager.getBranch();
  const lostAgents = findLostAgentEntries(branch, (id) => manager.getRecord(id) !== undefined);
  // With workflows off there is no SubagentWorkflow to resume with. The runs
  // get no notice, so they are reported once workflows are back on.
  const lostRuns = isWorkflowsEnabled() ? findLostWorkflowRuns(branch, (runId) => workflowTasks.has(runId)) : [];
  if (lostAgents.length === 0 && lostRuns.length === 0) return undefined;
  const stopped = getStatusLabel("stopped");
  const lostDetails = (id: string, description: string, headline: string, text: string, outputFile?: string): NotificationDetails => ({
    id,
    description,
    status: "stopped",
    outputFile,
    toolUses: 0,
    turnCount: 0,
    totalTokens: 0,
    durationMs: 0,
    // The row's collapsed preview is its first line, cut at 80 characters, so
    // that line says what the user needs at a glance: can it be resumed.
    resultPreview: `${headline}\n${text}`,
    lostWork: true,
  });

  const agents = lostAgents.map((entry) => {
    const reopen = reopenTarget(entry.type, entry.sessionFile, entry.worktreeLost);
    // The `.output` transcript lives in the OS temp dir, so it is offered only
    // while it is still there. It is often all that is left of an agent that
    // cannot be resumed, and a cheaper look at progress than a resume.
    const outputFile = entry.outputFile !== undefined && existsSync(entry.outputFile) ? entry.outputFile : undefined;
    const summary = `Background agent "${entry.description}" didn't finish before the previous session ended`;
    // A spawn still waiting for a slot has no session yet, so there is
    // nothing to resume. A queued resume has one, and reads as any lost run.
    const neverStarted = entry.status === "queued" && entry.sessionFile === undefined;
    const note = neverStarted
      ? "It was still queued for a slot when the previous session ended and never started, so there is nothing to resume. Spawn it again with the Agent tool if it is still needed."
      : reopen.ok
      ? "No completion record was found for it in the previous session. It may have been stopped, or it may have been running when the previous session ended — either way its transcript is saved, so its progress is not lost. " +
        (outputFile
          ? "Resume it by calling the Agent tool with `resume` set to its id, or check its output file for partial work, before assuming the task landed."
          : "Resume it by calling the Agent tool with `resume` set to its id, and ask for a status report before assuming the task landed.")
      : `It was running when the previous session ended and did not complete. It cannot be resumed — ${reopen.reason}.` +
        (outputFile ? " Check its output file for partial work." : "");
    const headline = neverStarted
      ? "queued when the previous session ended, never started — spawn it again"
      : reopen.ok
      ? "lost when the previous session ended — resume with Agent({ resume })"
      : `lost when the previous session ended — cannot be resumed: ${reopen.reason}`;
    return {
      id: entry.id,
      description: entry.description,
      xml: [
        `<task-notification>`,
        `<task-id>${entry.id}</task-id>`,
        outputFile ? `<output-file>${escapeXml(outputFile)}</output-file>` : null,
        `<status>${stopped}</status>`,
        `<summary>${escapeXml(summary)}</summary>`,
        `<note>${escapeXml(note)}</note>`,
        `</task-notification>`,
      ].filter(Boolean).join("\n"),
      details: lostDetails(entry.id, entry.description, headline, `${summary}. ${note}`, outputFile),
    };
  });

  const runs = lostRuns.map((entry) => {
    const resumable = savedRunResumable(entry);
    const summary = `Background workflow "${entry.name}" (run ${entry.runId}) didn't finish before the previous session ended`;
    const note = !resumable.ok
      ? `It was running when the previous session ended and did not complete. It cannot be resumed — ${resumable.reason}.`
      : resumable.replayable
        ? "No completion record was found for it in the previous session. It may have been stopped, or it may have been running when the previous session ended. To pick up where it left off, call SubagentWorkflow with `resumeFromRunId` set to its run id and the same args, if it had any; agent() calls return cached results up to the first one that failed, no longer matches or never started."
        : "It was running when the previous session ended and did not complete. Nothing of it can be replayed — no agent() call had finished, or its journal is gone — so running it again starts over.";
    const headline = !resumable.ok
      ? `lost when the previous session ended — cannot be resumed: ${resumable.reason}`
      : resumable.replayable
      ? "lost when the previous session ended — resume with resumeFromRunId"
      : "lost when the previous session ended — nothing to replay";
    return {
      id: entry.runId,
      description: entry.name,
      xml: [
        `<task-notification>`,
        `<task-id>${entry.runId}</task-id>`,
        `<status>${stopped}</status>`,
        `<summary>${escapeXml(summary)}</summary>`,
        `<note>${escapeXml(note)}</note>`,
        `</task-notification>`,
      ].join("\n"),
      details: lostDetails(entry.runId, `Workflow ${entry.name}`, headline, `${summary}. ${note}`),
    };
  });

  /** One notice per item, or one summary of them all above the cap (Claude Code's). */
  const block = (items: typeof agents, kind: string, howToResume: string): string | undefined => {
    if (items.length === 0) return undefined;
    if (items.length <= LOST_AGENT_NOTICE_LIMIT) return items.map((item) => item.xml).join("\n\n");
    return [
      `<task-notification>`,
      `<status>${stopped}</status>`,
      `<summary>${items.length} background ${kind} didn't finish before the previous session ended</summary>`,
      `<note>No completion record was found for them in the previous session. They may have been stopped, or they may have been running when the previous session ended. ${howToResume}</note>`,
      `<${kind}>`,
      ...items.map((item) => `${item.id}: ${escapeXml(item.description)}`),
      `</${kind}>`,
      `</task-notification>`,
    ].join("\n");
  };
  const content = [
    block(agents, "agents", "To resume one, call the Agent tool with `resume` set to its id."),
    block(runs, "workflows", "To resume one, call SubagentWorkflow with `resumeFromRunId` set to its run id and the same args, if it had any."),
  ].filter(Boolean).join("\n\n");
  // `others` names every further id, so the notice in the session accounts
  // for all of them, the summary above the cap included.
  const [first, ...others] = [...agents, ...runs].map((item) => item.details);
  const details: NotificationDetails = { ...first, ...(others.length > 0 && { others }) };
  return { message: { customType: NOTIFICATION_MESSAGE_TYPE, content, display: true, details } };
}


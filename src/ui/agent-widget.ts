/**
 * agent-widget.ts — The live subagent status bar, plus the shared formatting
 * helpers the fleet list, hub, viewer and tool results render with.
 *
 * `update()` owns the status-bar text and its 80 ms refresh timer; a
 * `setStatus` call is made only when the text actually changes.
 */

import { type AgentManager, isTopLevelAgent } from "../agent-manager.js";
import { getConfig } from "../agent-types.js";
import type { AgentInvocation, SubagentType, UIStyle } from "../types.js";
import type { SessionLike } from "../usage.js";

// ---- Constants ----

/** Braille spinner frames for animated running indicator. */
export const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/** Tool name → human-readable action for activity descriptions. */
const TOOL_DISPLAY: Record<string, string> = {
  read: "reading",
  bash: "running command",
  edit: "editing",
  write: "writing",
  grep: "searching",
  find: "finding files",
  ls: "listing",
};

// ---- Types ----

export type Theme = {
  fg(color: string, text: string): string;
  bold(text: string): string;
  bg?(color: string, text: string): string;
  getBgAnsi?(color: string): string;
};

export type UICtx = {
  readonly theme?: Theme;
  setStatus(key: string, text: string | undefined): void;
};

/** One in-flight tool call, as the activity subtext sees it. */
export interface ActiveToolCall {
  toolName: string;
  /** The call's arguments as sent, when the runner forwarded them. */
  args?: unknown;
}

/** Per-agent live activity state. */
export interface AgentActivity {
  activeTools: Map<string, ActiveToolCall>;
  /** The most recently completed call — shown between messages for quiet agents. */
  lastTool?: ActiveToolCall;
  /** Whether the most recent event was text streaming or tool completion. */
  lastActivity?: "text" | "tool";
  toolUses: number;
  responseText: string;
  session?: SessionLike;
  /** Current turn count. */
  turnCount: number;
  /** Effective max turns for this agent (undefined = unlimited). */
  maxTurns?: number;
}

/** Metadata attached to Agent tool results for custom rendering. */
export interface AgentDetails {
  displayName: string;
  description: string;
  subagentType: string;
  toolUses: number;
  tokens: string;
  durationMs: number;
  status: "queued" | "running" | "completed" | "steered" | "aborted" | "stopped" | "error" | "paused" | "background";
  /** Human-readable description of what the agent is currently doing. */
  activity?: string;
  /** Current spinner frame index (for animated running indicator). */
  spinnerFrame?: number;
  /** Show the ctrl+b hint on this running foreground call's row — one row per batch. */
  backgroundHint?: boolean;
  /** Short label for the model the run used, e.g. "haiku 4.5". */
  modelName?: string;
  /** Notable config tags (e.g. ["thinking: high", "isolated"]). */
  tags?: string[];
  /** Current turn count. */
  turnCount?: number;
  /** Effective max turns (undefined = unlimited). */
  maxTurns?: number;
  /** Estimated cost in USD; 0 when the model has no pricing data. */
  cost?: number;
  agentId?: string;
  error?: string;
}

// ---- Formatting helpers ----

/** Apply foreground styling while restoring it after nested foreground/full ANSI resets. */
export function fgPreservingNestedStyles(theme: Theme, color: string, text: string): string {
  const styledEmpty = theme.fg(color, "");
  const styleStart = styledEmpty.replace(/\u001b\[(?:0|39)m/g, "");
  return theme.fg(color, text.replace(/\u001b\[(?:0|39)m/g, reset => `${reset}${styleStart}`));
}

/** Format a token count compactly: "33.8k token", "1.2M token". */
export function formatTokens(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M token`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k token`;
  return `${count} token`;
}

/**
 * Format a cost as `~$0.0042`, or "" when there is nothing to show.
 *
 * The tilde is load-bearing: this is pi's own estimate from the model's listed
 * rates, not a billed figure, and the surfaces that print it sit next to token
 * counts that ARE exact.
 *
 * Nothing is printed for zero, which is also what a model with no pricing data
 * reports: `$0.00` beside a local model's tokens would claim its cost was
 * measured and found to be nothing, rather than never measured at all. For the
 * same reason a real cost too small for four decimals reads `<$0.0001` — it was
 * measured, and rounding it to `~$0.0000` would say the opposite.
 */
export function formatCost(cost: number): string {
  if (!(cost > 0)) return "";                     // also catches NaN
  if (cost < 0.0001) return "<$0.0001";
  if (cost >= 1) return `~$${cost.toFixed(2)}`;
  // Under a dollar: cents at minimum, four decimals at most, nothing trailing.
  // Most single runs land between a tenth of a cent and a dime, where rounding
  // to cents would collapse a 4x difference in spend into the same figure.
  const rounded = Number(cost.toFixed(4));
  const decimals = (String(rounded).split(".")[1] ?? "").length;
  return `~$${rounded.toFixed(Math.max(2, decimals))}`;
}

/**
 * Token count with optional context-fill % and compaction-count annotations.
 * Thresholds for percent: <70% dim, 70–85% warning, ≥85% error.
 * Compaction count rendered as `⇊N` in dim.
 *
 *   "12.3k token"               — no annotations
 *   "12.3k token (45%)"         — percent only
 *   "12.3k token (⇊2)"          — compactions only (e.g. right after compact)
 *   "12.3k token (45% · ⇊2)"    — both
 */
export function formatSessionTokens(
  tokens: number,
  percent: number | null,
  theme: Theme,
  compactions = 0,
): string {
  const tokenStr = formatTokens(tokens);
  const annot: string[] = [];
  if (percent !== null) {
    const color = percent >= 85 ? "error" : percent >= 70 ? "warning" : "dim";
    annot.push(theme.fg(color, `${Math.round(percent)}%`));
  }
  if (compactions > 0) {
    annot.push(theme.fg("dim", `⇊${compactions}`));
  }
  if (annot.length === 0) return tokenStr;
  return `${tokenStr} (${annot.join(" · ")})`;
}

/** Format turn count with optional max limit: "↻5≤30" or "↻5". */
export function formatTurns(turnCount: number, maxTurns?: number | null): string {
  return maxTurns != null ? `↻${turnCount}≤${maxTurns}` : `↻${turnCount}`;
}

/** `763.0s`: a duration in text the model reads. Screens use `formatElapsed`. */
export function formatMs(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

/** Coarse age of a past timestamp: `<1m`, `42m`, `5h`, `3d` (floored). */
export function formatAge(timestamp: number, now = Date.now()): string {
  const minutes = Math.floor((now - timestamp) / 60_000);
  if (minutes < 1) return "<1m";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

/** `763.0s`, or `763.0s (running)`: a run's duration in text the model reads. */
export function formatDuration(startedAt: number, completedAt?: number): string {
  if (completedAt) return formatMs(completedAt - startedAt);
  return `${formatMs(Date.now() - startedAt)} (running)`;
}

/** Get display name for any agent type (built-in or custom). */

/** `↓ 13.1k tokens` — down-arrow prefix, compact magnitude, plural "tokens". */
export function formatFleetTokens(count: number): string {
  let compact: string;
  if (count >= 1_000_000) compact = `${(count / 1_000_000).toFixed(1)}M`;
  else if (count >= 1_000) compact = `${(count / 1_000).toFixed(1)}k`;
  else compact = `${count}`;
  return `↓ ${compact} tokens`;
}

export function getDisplayName(type: SubagentType): string {
  return getConfig(type).displayName;
}

/** Short label for prompt mode: "twin" for append, nothing for replace (the default). */
export function getPromptModeLabel(type: SubagentType): string | undefined {
  const config = getConfig(type);
  return config.promptMode === "append" ? "twin" : undefined;
}

/**
 * Mode label is not included — callers add it where they want it.
 *
 * Both model forms come back so each surface can pick by width; the
 * "(asked X)" annotation is applied here rather than by callers, so a value the
 * spawn did not honor cannot be rendered as though it had been (#182).
 */
export function buildInvocationTags(
  invocation: AgentInvocation | undefined,
): { modelName?: string; modelId?: string; thinking?: string; tags: string[] } {
  const tags: string[] = [];
  if (!invocation) return { tags };
  const asked = (value: string | undefined, requested: string | undefined): string | undefined =>
    value && requested && requested !== value ? `${value} (asked ${requested})` : value;
  const thinking = asked(invocation.thinking, invocation.requestedThinking);
  if (thinking) tags.push(`thinking: ${thinking}`);
  if (invocation.isolated) tags.push("isolated");
  if (invocation.isolation === "worktree") tags.push("worktree");
  if (invocation.inheritContext) tags.push("inherit context");
  if (invocation.runInBackground) tags.push("background");
  if (invocation.maxTurns != null) tags.push(`max turns: ${invocation.maxTurns}`);
  return {
    modelName: asked(invocation.modelName, invocation.requestedModel),
    modelId: asked(invocation.modelId, invocation.requestedModel),
    thinking,
    tags,
  };
}

/**
 * Truncate text to a single line, max `len` chars.
 *
 * Takes the LAST non-empty line, not the first: `responseText` is the assistant
 * message's streamed text so far, and while an agent works the line that reads
 * as "what is it doing now" is the tail of that stream. The first line completes
 * as soon as the first `\n` arrives, so picking it would pin the subtext to the
 * message's opening sentence for the rest of the message.
 */
function truncateLine(text: string, len = 60): string {
  let end = text.length;
  for (;;) {
    const start = text.lastIndexOf("\n", end - 1) + 1;
    const line = text.slice(start, end).trim();
    if (line) return line.length <= len ? line : line.slice(0, len) + "…";
    if (start === 0) return "";
    end = start - 1;
  }
}

/** The part of a tool call's args worth naming in the subtext: the file or the pattern. */
function argHint(toolName: string, args: unknown): string | undefined {
  if (typeof args !== "object" || args === null) return undefined;
  const a = args as Record<string, unknown>;
  const str = (v: unknown): string | undefined =>
    typeof v === "string" && v.trim() ? v.trim() : undefined;
  switch (toolName) {
    case "read":
    case "edit":
    case "write":
    case "ls":
      return str(a.path);
    case "grep":
    case "find": {
      const pattern = str(a.pattern);
      return pattern && `'${pattern}'`;
    }
    default:
      return undefined;
  }
}

/** Tool name → past-tense action, for the last completed call. */
const TOOL_PAST: Record<string, string> = {
  read: "read",
  bash: "ran command",
  edit: "edited",
  write: "wrote",
  grep: "searched",
  find: "found files",
  ls: "listed",
};

/** One active call as a verb phrase: `editing src/foo.ts`, `running command`. */
function describeToolCall(call: ActiveToolCall): string {
  const action = TOOL_DISPLAY[call.toolName] ?? call.toolName;
  const hint = argHint(call.toolName, call.args);
  return hint ? `${action} ${hint}` : action;
}

/** The last completed call, past tense: `read src/auth.ts`, `searched 'cleanup'`. */
export function describeCompletedToolCall(call: ActiveToolCall): string {
  const action = TOOL_PAST[call.toolName] ?? call.toolName;
  const hint = argHint(call.toolName, call.args);
  return hint ? `${action} ${hint}` : action;
}

/** Activity subtext: tool calls as verb phrases (`editing src/foo.ts`), else the last completed call, else the last streamed output line. */
export function describeActivity(
  activeTools: Map<string, ActiveToolCall>,
  responseText?: string,
  lastTool?: ActiveToolCall,
  preferLastTool = false,
): string {
  if (activeTools.size > 0) {
    const phrases: string[] = [];
    for (const call of activeTools.values()) {
      const phrase = describeToolCall(call);
      if (!phrases.includes(phrase)) phrases.push(phrase);
    }
    const shown = phrases.slice(0, 3).join(", ");
    const more = phrases.length - 3;
    const text = more > 0 ? `${shown} +${more} more` : shown;
    return text.length <= 60 ? `${text}…` : `${text.slice(0, 59)}…`;
  }

  // When a completed tool call is more recent than narration, show what was just done
  if (preferLastTool && lastTool) {
    return describeCompletedToolCall(lastTool);
  }

  // Show truncated response text if available
  if (responseText && responseText.trim().length > 0) {
    return truncateLine(responseText);
  }

  // Fall back to completed tool call if no response text
  if (lastTool) {
    return describeCompletedToolCall(lastTool);
  }

  return "thinking…";
}

// ---- Widget manager ----

export class AgentWidget {
  private uiCtx: UICtx | undefined;
  private widgetFrame = 0;
  private widgetInterval: ReturnType<typeof setInterval> | undefined;

  /** Last status bar text, used to avoid redundant setStatus calls. */
  private lastStatusText: string | undefined;

  constructor(
    private manager: AgentManager,
    private uiStyle: () => UIStyle = () => "pi",
  ) {}

  /** Set the UI context (grabbed from first tool execution). */
  setUICtx(ctx: UICtx) {
    if (ctx !== this.uiCtx) {
      this.uiCtx = ctx;
      this.lastStatusText = undefined;
    }
  }

  /** Ensure the status bar update timer is running. */
  ensureTimer() {
    if (!this.widgetInterval) {
      this.widgetInterval = setInterval(() => this.update(), 80);
    }
  }

  /** Force an immediate status update. */
  update() {
    if (!this.uiCtx) return;
    const allAgents = this.manager.listAgents().filter(isTopLevelAgent);

    let runningCount = 0;
    let queuedCount = 0;
    for (const a of allAgents) {
      if (a.status === "running") { runningCount++; }
      else if (a.status === "queued") { queuedCount++; }
    }
    const hasActive = runningCount > 0 || queuedCount > 0;

    // Nothing active — clear status
    if (!hasActive) {
      if (this.lastStatusText !== undefined) {
        this.uiCtx.setStatus("subagents", undefined);
        this.lastStatusText = undefined;
      }
      if (this.widgetInterval) { clearInterval(this.widgetInterval); this.widgetInterval = undefined; }
      return;
    }

    // Status bar — only call setStatus when the text actually changes
    let newStatusText: string | undefined;
    if (hasActive) {
      const statusParts: string[] = [];
      if (runningCount > 0) statusParts.push(`${runningCount} running`);
      if (queuedCount > 0) statusParts.push(`${queuedCount} queued`);
      const total = runningCount + queuedCount;
      const countLabel = `${statusParts.join(", ")} agent${total === 1 ? "" : "s"}`;
      const th = this.uiCtx.theme;
      const isPi = (this.uiStyle?.() ?? "pi") === "pi";
      if (th && isPi) {
        try {
          const icon = runningCount > 0
            ? th.fg("accent", SPINNER[this.widgetFrame % SPINNER.length] ?? "●")
            : th.fg("muted", "◦");
          newStatusText = `${icon} ${th.fg("dim", countLabel)}`;
        } catch {
          newStatusText = countLabel;
        }
      } else {
        newStatusText = countLabel;
      }
    }
    if (newStatusText !== this.lastStatusText) {
      this.uiCtx.setStatus("subagents", newStatusText);
      this.lastStatusText = newStatusText;
    }

    this.widgetFrame++;
  }

  dispose() {
    if (this.widgetInterval) {
      clearInterval(this.widgetInterval);
      this.widgetInterval = undefined;
    }
    if (this.uiCtx) {
      this.uiCtx.setStatus("subagents", undefined);
    }
    this.lastStatusText = undefined;
  }
}

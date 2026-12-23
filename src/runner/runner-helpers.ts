/**
 * runner-helpers.ts — session text collection, error extraction, abort forwarding, and run observation.
 */

import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { AgentSession, AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { extractText } from "../context.js";
import { clearDurableContextUsage } from "../usage.js";
import { getGraceTurns } from "./runner-settings.js";
import type { RunOptions } from "./runner-types.js";

/**
 * Subscribe to a session and collect the last assistant message text.
 * Returns an object with a `getText()` getter and an `unsubscribe` function.
 */
export function collectResponseText(session: AgentSession): { getText: () => string; unsubscribe: () => void } {
  let text = "";
  const unsubscribe = session.subscribe((event: AgentSessionEvent) => {
    if (event.type === "message_start" && event.message.role === "assistant") {
      text = "";
    }
    if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
      text += event.assistantMessageEvent.delta;
    }
  });
  return { getText: () => text, unsubscribe };
}

/**
 * Get the last non-empty assistant text produced during THIS invocation.
 */
export function getLastAssistantText(session: AgentSession, startIndex = 0): string {
  for (let i = session.messages.length - 1; i >= startIndex; i--) {
    const msg = session.messages[i];
    if (msg.role !== "assistant") continue;
    const text = extractText(msg.content).trim();
    if (text) return text;
  }
  return "";
}

/**
 * The last assistant message at or after `startIndex`: how this invocation's
 * final turn ended.
 */
export function finalAssistant(session: AgentSession, startIndex = 0): AssistantMessage | undefined {
  for (let i = session.messages.length - 1; i >= startIndex; i--) {
    const msg = session.messages[i];
    if (msg.role === "assistant") return msg as AssistantMessage;
  }
  return undefined;
}

/**
 * Error message of THIS invocation's final assistant message, when that turn
 * failed. Three failure shapes, all keyed off how the final turn STOPPED:
 *   - stopReason "error": a provider failure pi resolved instead of rejecting
 *     (any text; partial output is surfaced separately).
 *   - stopReason "aborted": the run was cut short, e.g. an extension inside the
 *     child called `ctx.abort()` (#494). Aborts this extension causes still
 *     settle as "stopped" (parent/user stop) or "aborted" (turn limit): the
 *     manager's `settleOutcome` ranks both above a failure.
 *   - stopReason "length" with NO text: a silent max-token death — the run hit
 *     the output-token ceiling before writing anything, which would otherwise
 *     land as a "completed" run with an empty result (the #144 symptom).
 * Everything else completes: a clean "stop"/"toolUse" final, and — crucially — a
 * "length" stop that DID produce text (a legitimate truncated-but-useful answer).
 * Bounded by `startIndex` (like the text fallback) so a resume that produced no
 * assistant message of its own never inherits a PRIOR turn's stop reason.
 */
export function finalTurnError(session: AgentSession, startIndex = 0): string | undefined {
  const msg = finalAssistant(session, startIndex);
  if (msg?.stopReason === "error") return msg.errorMessage?.trim() || "provider error with no output";
  if (msg?.stopReason === "aborted") return msg.errorMessage?.trim() || "run was aborted";
  if (msg?.stopReason === "length" && !extractText(msg.content).trim()) {
    return "run hit the output token limit before producing any text";
  }
  return undefined;
}

/** The per-run callbacks a spawn and a resume share, plus the resolved turn limit. */
export type RunObserverOptions = Pick<RunOptions, "onTurnEnd" | "onTextDelta" | "onToolActivity" | "onAssistantUsage" | "onCompaction"> & {
  /** Already resolved: undefined = unlimited. */
  maxTurns?: number;
  /** Durable runs stop their own engine, not Pi's inactive native engine. */
  abort?: () => void;
  onAssistantMessage?: (message: Extract<AgentSessionEvent, { type: "message_end" }>["message"]) => void;
  /** Durable counts provider boundaries, before tools, only when more work remains. */
  toolBoundariesOnly?: boolean;
};

/**
 * Observe one prompt of a session — a spawn's or a resume's — and enforce its
 * turn limit: steer once at `maxTurns`, hard-abort after the grace turns.
 */
export function observeRun(session: AgentSession, options: RunObserverOptions): {
  steered: boolean;
  aborted: boolean;
  unsubscribe: () => void;
  settleControls: () => Promise<void>;
} {
  let turnCount = 0;
  const pendingControls: Promise<unknown>[] = [];
  let currentMessageText = "";
  const run = {
    steered: false,
    aborted: false,
    unsubscribe: () => {},
    settleControls: async () => { await Promise.all(pendingControls); },
  };
  const graceTurns = getGraceTurns();
  const accountedMessages = new WeakSet<object>();
  run.unsubscribe = session.subscribe((event: AgentSessionEvent) => {
    if (event.type === "turn_end") {
      turnCount++;
      options.onTurnEnd?.(turnCount);
      if (options.maxTurns != null && (!options.toolBoundariesOnly || (event.message?.role === "assistant" && event.message.content.some((part) => part.type === "toolCall")))) {
        if (!run.steered && turnCount >= options.maxTurns) {
          run.steered = true;
          pendingControls.push(session.steer("You have reached your turn limit. Wrap up immediately — provide your final answer now."));
        } else if (run.steered && turnCount >= options.maxTurns + graceTurns) {
          run.aborted = true;
          if (options.abort) options.abort();
          else void session.abort();
        }
      }
    }
    if (event.type === "message_start") {
      currentMessageText = "";
    }
    if (event.type === "message_update") {
      const ame = event.assistantMessageEvent;
      if (ame.type === "text_delta") {
        currentMessageText += ame.delta;
        options.onTextDelta?.(ame.delta, currentMessageText);
      }
    }
    if (event.type === "tool_execution_start") {
      options.onToolActivity?.({ type: "start", toolName: event.toolName, toolCallId: event.toolCallId, args: event.args });
    }
    if (event.type === "tool_execution_end") {
      options.onToolActivity?.({ type: "end", toolName: event.toolName, toolCallId: event.toolCallId });
    }
    if (event.type === "message_end" && event.message.role === "assistant" && !accountedMessages.has(event.message)) {
      accountedMessages.add(event.message);
      options.onAssistantMessage?.(event.message);
      const u = (event.message as any).usage;
      if (u) options.onAssistantUsage?.({
        input: u.input ?? 0,
        output: u.output ?? 0,
        cacheWrite: u.cacheWrite ?? 0,
        cacheRead: u.cacheRead ?? 0,
        cost: u.cost?.total ?? 0,
      });
    }
    if (event.type === "compaction_end" && !event.aborted && event.result) {
      clearDurableContextUsage(session);
      options.onCompaction?.({ reason: event.reason, tokensBefore: event.result.tokensBefore });
    }
  });
  return run;
}

/**
 * Wire an AbortSignal to abort a session.
 * Returns a cleanup function to remove the listener.
 */
export function forwardAbortSignal(session: AgentSession, signal?: AbortSignal): () => void {
  if (!signal) return () => {};
  const onAbort = () => session.abort();
  signal.addEventListener("abort", onAbort, { once: true });
  return () => signal.removeEventListener("abort", onAbort);
}

/**
 * The abort handler currently owning one session's extension `ctx.abort()`.
 * A session is reused across runs (resumes), so the handler is swapped per
 * run and cleared in finally. Binding `abortHandler` once reads this map at
 * call time.
 */
const sessionAbortHandlers = new WeakMap<AgentSession, () => void>();

/** Install the handler `ctx.abort()` invokes for `session`, or clear it. */
export function setSessionAbortHandler(session: AgentSession, handler: (() => void) | undefined): void {
  if (handler) sessionAbortHandlers.set(session, handler);
  else sessionAbortHandlers.delete(session);
}

/** Invoke the session's current extension abort handler, if any. */
export function dispatchSessionAbort(session: AgentSession): void {
  sessionAbortHandlers.get(session)?.();
}

export function resolveConfiguredSessionDir(sessionDir: string | undefined, cwd: string): string | undefined {
  if (!sessionDir) return undefined;
  if (sessionDir === "~" || sessionDir.startsWith("~/")) return resolve(homedir(), sessionDir.slice(2));
  if (isAbsolute(sessionDir)) return sessionDir;
  return resolve(cwd, sessionDir);
}

/**
 * runner-settings.ts — settings and model resolution for the subagent runner.
 */

import type { Model } from "@earendil-works/pi-ai";
import { getAgentConfig } from "../agent-types.js";
import { resolveModel } from "../model-resolver.js";
import type { SessionLayout } from "../types.js";

/** Default max turns. undefined = unlimited (no turn limit). */
let defaultMaxTurns: number | undefined;

/** Normalize max turns. undefined or 0 = unlimited, otherwise minimum 1. */
export function normalizeMaxTurns(n: number | undefined): number | undefined {
  if (n == null || n === 0) return undefined;
  return Math.max(1, n);
}

/** Get the default max turns value. undefined = unlimited. */
export function getDefaultMaxTurns(): number | undefined { return defaultMaxTurns; }
/** Set the default max turns value. undefined or 0 = unlimited, otherwise minimum 1. */
export function setDefaultMaxTurns(n: number | undefined): void { defaultMaxTurns = normalizeMaxTurns(n); }

export type MaxTurnsLookup = (type: string) => number | undefined;

const globalMaxTurnsLookup: MaxTurnsLookup = (type) => getAgentConfig(type)?.maxTurns;

/**
 * The turn limit a run of `type` enforces. One resolver for spawns and resumes;
 * `lookup` reads the agent registry the type belongs to (the process-global one
 * by default, or a branch's). A spawn prefers the call's explicit limit; a
 * resume prefers the agent file's current `max_turns`, then the call's, then
 * the limit it was spawned with. `undefined` = unlimited.
 */
export function resolveMaxTurns(
  type: string,
  options: {
    lookup?: MaxTurnsLookup;
    explicit?: number;
    spawned?: number;
    resume?: boolean;
  } = {},
): number | undefined {
  const configMaxTurns = (options.lookup ?? globalMaxTurnsLookup)(type);
  const ordered = options.resume
    ? [configMaxTurns, options.explicit, options.spawned, defaultMaxTurns]
    : [options.explicit, configMaxTurns, defaultMaxTurns];
  return normalizeMaxTurns(ordered.find((n) => n != null));
}

/**
 * The turn limit a run of `type` will actually enforce: an explicit value if the
 * caller supplied one, else the agent's own `max_turns`, else the project
 * default. `undefined` = unlimited.
 */
export function resolveEffectiveMaxTurns(type: string, explicit?: number): number | undefined {
  return resolveMaxTurns(type, { explicit });
}

/**
 * Project default for `persist_session`, from the `rememberAgents` setting.
 */
let rememberAgents = true;

/** Whether subagent sessions are persisted by default. */
export function getRememberAgents(): boolean { return rememberAgents; }
/** Set whether subagent sessions are persisted by default. */
export function setRememberAgents(b: boolean): void { rememberAgents = b; }

/**
 * Where a persisted subagent session is created, from the `sessionLayout`
 * setting. `per-parent` by default: pi reads its sessions folder one level
 * deep, so a child saved in a folder of its own stays out of `--continue`,
 * `/resume` and id lookup, which then show only the user's conversations.
 */
let sessionLayout: SessionLayout = "per-parent";

/** Where persisted subagent sessions are created. */
export function getSessionLayout(): SessionLayout { return sessionLayout; }
/** Set where persisted subagent sessions are created. */
export function setSessionLayout(layout: SessionLayout): void { sessionLayout = layout; }

/** Additional turns allowed after the soft limit steer message. */
let graceTurns = 5;
/** Headless parent wait in minutes; 0 = no limit. */
let headlessWaitMinutes = 0;

/** Get the grace turns value. */
export function getGraceTurns(): number { return graceTurns; }
/** Set the grace turns value (minimum 1). */
export function setGraceTurns(n: number): void { graceTurns = Math.max(1, n); }

/** Get the headless wait in minutes (0 = no limit). */
export function getHeadlessWaitMinutes(): number { return headlessWaitMinutes; }
/** Set the headless wait in minutes (0 = no limit). */
export function setHeadlessWaitMinutes(n: number): void { headlessWaitMinutes = Math.max(0, n); }

/**
 * Default providers whose subagents inherit the uncut parent system prompt.
 * Bridge providers (such as claude-bridge) rely on matching the parent's
 * exact assembled prompt to project it into portable parts without harness leakage.
 */
export const DEFAULT_UNCUT_PROMPT_PROVIDERS: readonly string[] = ["claude-bridge"];

let uncutPromptProviders = new Set<string>(DEFAULT_UNCUT_PROMPT_PROVIDERS);

/** Providers configured to inherit the uncut parent system prompt. */
export function getUncutPromptProviders(): ReadonlySet<string> {
  return uncutPromptProviders;
}

/** Set the providers that receive the uncut parent system prompt. */
export function setUncutPromptProviders(providers: readonly string[]): void {
  uncutPromptProviders = new Set(providers.map((p) => p.trim()).filter(Boolean));
}

/** Check whether a provider receives the uncut parent prompt. */
export function isUncutPromptProvider(provider?: string): boolean {
  if (!provider) return false;
  const target = provider.toLowerCase();
  for (const p of uncutPromptProviders) {
    if (p.toLowerCase() === target) return true;
  }
  return false;
}

export type ConfiguredModelFailure = "not-found" | "unavailable";

export interface ConfiguredModelResult {
  model: Model<any> | undefined;
  reason?: ConfiguredModelFailure;
}

/**
 * Resolve a pinned `model:` against the registry in one pass. When it resolves
 * to nothing, `reason` distinguishes a model the registry does not know from
 * one it knows but cannot offer (provider not authenticated or model disabled)
 * — the wording the spawn warning uses.
 */
export function resolveConfiguredModel(
  registry: { find(provider: string, modelId: string): Model<any> | undefined; getAvailable?(): Model<any>[] },
  configModel: string | undefined,
): ConfiguredModelResult {
  if (!configModel) return { model: undefined };
  const slashIdx = configModel.indexOf("/");
  let found: Model<any> | undefined;
  if (slashIdx !== -1) {
    const provider = configModel.slice(0, slashIdx);
    const modelId = configModel.slice(slashIdx + 1);

    const available = registry.getAvailable?.();
    const availableKeys = available
      ? new Set(available.map((m: any) => `${m.provider}/${m.id}`))
      : undefined;
    const isAvailable = (p: string, id: string) =>
      !availableKeys || availableKeys.has(`${p}/${id}`);

    found = registry.find(provider, modelId);
    if (found && isAvailable(provider, modelId)) return { model: found };
  }
  const available = registry.getAvailable?.();
  if (available) {
    const resolved = resolveModel(configModel, {
      find: registry.find.bind(registry),
      getAll: () => available,
    });
    if (typeof resolved !== "string") return { model: resolved };
  }

  const notFound = slashIdx === -1 || !found;
  return { model: undefined, reason: notFound ? "not-found" : "unavailable" };
}

/**
 * Try to find the right model for an agent type.
 * Priority: explicit option > config.model > parent model.
 */
export function resolveDefaultModel(
  parentModel: Model<any> | undefined,
  registry: { find(provider: string, modelId: string): Model<any> | undefined; getAvailable?(): Model<any>[] },
  configModel?: string,
): Model<any> | undefined {
  return resolveConfiguredModel(registry, configModel).model ?? parentModel;
}

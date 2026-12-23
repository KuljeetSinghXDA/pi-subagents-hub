// Persistence for pi-subagents-hub operational settings.
// - Global:  ~/.pi/agent/subagents.json (via getAgentDir()) — machine-wide defaults
// - Project: <cwd>/.pi/subagents.json — per-project overrides; wins over global on load
// /agents → Settings writes the project file when the project already has
// one, and the global file otherwise — a settings change must not leave a
// `.pi` directory in every repo the user happens to be in (#391).

import { existsSync, mkdirSync, readFileSync, type Stats, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { errorCode } from "./process.js";
import type { AgentMentionMode, CacheRetentionSetting, JoinMode, SessionLayout, UIStyle, ViewerStyle } from "./types.js";
import { MAX_WORKTREE_TIMEOUT_SECONDS, MIN_WORKTREE_TIMEOUT_SECONDS } from "./worktree.js";

export type { UIStyle };

export interface SubagentsSettings {
  maxConcurrent?: number;
  /**
   * Max concurrent FOREGROUND (blocking) agents — `0` = unlimited, the default,
   * which preserves the behaviour that has always applied: nothing bounded
   * foreground work, and pi dispatches a message's tool calls through
   * `Promise.all`, so an unqualified fan-out of blocking `Agent` calls runs all
   * at once. Set it to bound that (#253 — on local models, parallel agents
   * thrash the prompt cache).
   *
   * Deliberately independent of `maxConcurrent` rather than folded into it: a
   * foreground agent blocks the parent anyway, so charging it to the background
   * pool would let a saturated pool starve the main session of work it could
   * have done itself.
   *
   * Bounds only spawns a caller is blocking on inline. Nested children are
   * exempt — their parent is blocked awaiting them, so queueing a child behind
   * its own parent would deadlock — and so are detached spawns from
   * cross-extension RPC or `@handle` mentions, which block nobody and are
   * documented to start immediately. Foreground `resume` is also outside the
   * pool: it reuses an existing session and never reaches the spawn path, so
   * several blocking resumes in one message can still exceed the limit.
   */
  maxConcurrentForeground?: number;
  /**
   * Cap on running nested children (outside workflows) — `0` = unlimited,
   * default 10. A nested spawn over it is refused, not queued, and the parent
   * is told to do the work itself (#427). Top-level and workflow agents neither
   * count nor are refused.
   */
  maxConcurrentNested?: number;
  /**
   * 0 = unlimited — the extension's single source of truth for that convention:
   * `normalizeMaxTurns()` in agent-runner.ts treats 0 → `undefined`, and the
   * `/agents` → Settings input prompt explicitly says "0 = unlimited".
   */
  defaultMaxTurns?: number;
  graceTurns?: number;
  /**
   * How long a headless parent (`pi -p`, JSON mode) waits, in minutes, for
   * background agents and workflows after its turn ends before stopping them —
   * `0` = no limit, the default. `10` matches Claude Code's ceiling.
   */
  headlessWaitMinutes?: number;
  defaultJoinMode?: JoinMode;
  /**
   * Whether a top-level `Agent` spawn that doesn't say runs detached.
   * Defaults to `true`, following Claude Code, where the agent backgrounds
   * unless the caller passes `run_in_background: false`. Set `false` to restore
   * the previous behaviour, where an unqualified spawn blocked the turn and
   * returned its result inline.
   *
   * Top-level only. Nested spawns (a subagent spawning its own) still default
   * to foreground so simple sub-tasks return inline; explicit `run_in_background: true`
   * delivers a `<task-notification>` completion steer to the parent when the child finishes.
   *
   * An explicit `run_in_background` on the call, or in the agent file's
   * frontmatter, overrides this in both directions; the setting only decides
   * what "unspecified" means.
   */
  backgroundByDefault?: boolean;
  /**
   * Master switch for the schedule subagent feature. Defaults to `true`.
   * When `false`: the `Agent` tool's `schedule` param + its guideline are
   * stripped from the tool spec at registration (zero LLM-context cost), the
   * scheduler doesn't bind to the session, and the `/agents → Scheduled jobs`
   * menu entry is hidden. Schema-level removal applies at extension load
   * (next pi session); runtime menu/runtime-fire short-circuit is immediate.
   */
  schedulingEnabled?: boolean;
  /**
   * When true, the effective model of each subagent spawn is validated
   * against `enabledModels` from pi's settings — both global
   * (`<agentDir>/settings.json`) and project-local (`<cwd>/.pi/settings.json`),
   * with project overriding global (mirrors pi's SettingsManager deep-merge).
   *
   * scopeModels guards against runtime LLM choices, not user-level config.
   * Out-of-scope handling reflects this:
   *   - Caller-supplied via `Agent({ model: "..." })` (only when frontmatter
   *     has no `model:`, since frontmatter is authoritative): hard error
   *     returned to the orchestrator, listing the allowed models. The LLM
   *     made an explicit out-of-scope choice and gets explicit feedback.
   *   - Frontmatter-pinned: warning toast + the pinned model runs. The
   *     agent's author/installer chose this; trust it.
   *   - Parent-inherited (neither caller nor frontmatter sets a model):
   *     warning toast + parent's model runs. The user chose the parent's
   *     model when starting the session; trust it.
   *
   * No-op when pi's `enabledModels` is empty or absent — nothing to validate
   * against. Defaults to false: subagents may use any model.
   */
  scopeModels?: boolean;
  /**
   * When true, an unreadable or unparseable agent `.md` aborts extension load
   * instead of being skipped with a warning — pi exits, naming the file.
   *
   * Startup only, by design. Mid-session reloads (one per `Agent` call) keep
   * warning: a bad edit at 3pm should not kill the session on the next
   * unrelated spawn, where the failure would look disconnected from its cause.
   * For a checked-in `.pi/agents/`, failing at startup is the point — the
   * alternative is running a *different* agent than the file names.
   * Defaults to false.
   */
  strictAgentFiles?: boolean;
  /**
   * When true, the three built-in default agents (general-purpose, Explore, Plan)
   * are not registered at startup. User-defined agents from project/global custom
   * agent dirs are completely unaffected — only the hardcoded DEFAULT_AGENTS are suppressed.
   * Defaults to false.
   */
  disableDefaultAgents?: boolean;
  /**
   * Which Agent tool description the LLM sees. "full" (default) is the rich
   * Claude Code-style prompt; "compact" is a ~75% smaller version (one-line
   * agent type list, terse usage notes) for small/local models where tool-spec
   * tokens are expensive; "custom" reads `.pi/agent-tool-description.md`
   * (project, falling back to `<agentDir>/agent-tool-description.md`) with
   * `{{placeholder}}` substitution — a missing/empty file falls back to "full".
   * The mode is read once at tool registration — changing it applies on the
   * next pi session.
   */
  toolDescriptionMode?: ToolDescriptionMode;
  /**
   * Where the workflow script-writing reference lives: `"inline"` (default)
   * keeps it in the `SubagentWorkflow` tool description, `"skill"` points at
   * the shipped `workflow-authoring` skill instead. Read once at tool
   * registration, so a change applies on the next pi session.
   */
  workflowReference?: "inline" | "skill";
  /**
   * How the main model gets the `Agent` tool (#235). "on" (default) offers it;
   * "off" withholds it, so the model cannot start agents itself. Only the
   * model loses it: workflows and the agents they start, `@type` mentions,
   * running agents, scheduled jobs and cross-extension RPC are unaffected.
   * `/agents tool on|off` overrides it for one session. Applies immediately.
   */
  agentToolExposure?: AgentToolExposureMode;
  /**
   * Whether the Claude Code-style FleetView (the navigable main+subagents list
   * rendered below the editor) is shown. Defaults to `true`. Pure-UI: when off,
   * the list never registers and the global key handler never captures input.
   */
  fleetView?: boolean;
  /**
   * Whether `@handle message` typed at the prompt is routed to that subagent
   * instead of the main model, and whether `@` offers running agents alongside
   * pi's file completion. Defaults to `model`. Applied live.
   *
   *   - `model`: mentioning an agent that is not running asks the main model to
   *     spawn it with the `Agent` tool, Claude Code's behaviour. Costs a turn,
   *     and the model writes the agent's prompt rather than your text being it.
   *   - `direct`: that agent is started here instead, with the typed message as
   *     its prompt and no main-model turn spent.
   *   - `off`: the input hook falls straight through and the stacked
   *     autocomplete provider delegates everything back to pi's built-in one.
   *
   * Messaging a running agent and resuming a finished one are direct in both
   * `model` and `direct`.
   */
  agentMentions?: AgentMentionMode;
  /**
   * Whether subagents persist their pi session by default, so `@handle`,
   * `Agent({ resume })` and a workflow's `resume` can reopen an agent's
   * conversation long after its in-memory record is gone.
   * Defaults to `true`. Per-agent `persist_session:` frontmatter overrides it
   * in both directions. Turning it off restores the previous behaviour, where
   * a handle stops resolving once the record is evicted — ~10 minutes after
   * the agent finishes, and only if its result was consumed — and
   * mentioning it starts a fresh run instead. Where the sessions go is
   * `sessionLayout`.
   */
  rememberAgents?: boolean;
  /**
   * Where a persisted subagent's session file is created. Defaults to
   * `per-parent`: a folder named after the spawning session's id, beside that
   * session, so `pi --continue`, `/resume` and id lookup list only the user's
   * own conversations. `flat` creates it in pi's own session folder for the
   * agent's cwd, as before, which is normally beside the spawning session.
   * An agent's `session_dir:` frontmatter wins over both.
   */
  sessionLayout?: SessionLayout;
  /**
   * Project/global default for writing each subagent's `.output` transcript
   * (a JSON-lines copy of the run, stored under the OS temp dir).
   * Defaults to `true`. Set `false` to make transcripts opt-in for the whole
   * project (e.g. a repo that shouldn't leave run transcripts on disk for backup
   * or DLP tooling to ingest). A custom agent's `output_transcript` frontmatter
   * overrides this per agent. This governs only the transcript — it does NOT
   * affect the persisted pi session (`persist_session`), worktree commits
   * (`isolation: worktree`), or memory files.
   */
  outputTranscript?: boolean;
  /**
   * Whether `isolation: "worktree"` may create a worktree at all. Defaults to
   * `true`. Set `false` on a repo where worktrees are too slow or too large to
   * be worth it (#184): a requested worktree is then dropped and the agent runs
   * in the main checkout.
   *
   * The drop is deliberately silent — there is no per-result note, because the
   * setting exists for projects whose model asks for a worktree on every call,
   * where a note would be noise on every result. What keeps the orchestrator
   * from claiming a `pi-agent-*` branch anyway is that it is never told the
   * capability exists: `isolationParam` (invocation-config.ts) drops the field
   * from both tool schemas, and `isolationGuideline` (index.ts) drops the
   * matching prose from the full and compact descriptions — a custom one opts
   * in via the `{{isolationGuideline}}` placeholder. Anything that
   * reintroduces the prose has to reintroduce a note with it.
   *
   * Deliberately a downgrade rather than an error. The fail-loud rule covers
   * worktrees that *cannot* be created; this is the user declining one, and
   * throwing would reject exactly the calls that the `isolation: "off"` value
   * exists to tolerate. Enforced below the tool boundary, so it also covers the
   * scheduler and the unvalidated cross-extension RPC path.
   */
  worktreeIsolation?: boolean;
  /**
   * Seconds `git worktree add` may take before the spawn fails. Default `30`,
   * the value this was hardcoded to; accepted range 30–3600.
   *
   * Exists for large repositories, where a checkout can take minutes. Without
   * it the failure was indistinguishable from "not a git repo" and the copy
   * was silently dropped instead of the caller being told what to change.
   * Applied when the worktree is created, so a change takes effect on the next
   * isolated spawn.
   */
  worktreeTimeoutSeconds?: number;
  /**
   * Master switch for scripted workflows. Defaults to `true`.
   *
   * Off is not a soft hide: the `SubagentWorkflow` tool is never registered, so
   * the model is not told it exists and cannot call it, the `/agents`
   * Workflows entry is hidden, and `--subagents-workflow-file` is refused.
   *
   * Absent is not the same as `true`. Unset means *auto*: on, but yielding to
   * another extension that already offers a workflow tool, because two
   * orchestrators in one tool spec is a worse default than none — the model
   * has to guess which to call, and pays for both descriptions to find out.
   * Setting it explicitly pins the answer in both directions: `true` keeps
   * ours whatever else is loaded, `false` is off regardless. See
   * `resolveWorkflowCollisions` in index.ts.
   *
   * Read once at extension init, before registration, so flipping it in
   * `/agents → Settings` takes effect on the next pi session — the same
   * contract `schedulingEnabled` has, and for the same reason: a tool spec is
   * fixed once pi has it.
   */
  workflowsEnabled?: boolean;
  /**
   * Hard ceiling on nested subagent delegation, counted from the main session:
   * main = 0, its subagents = 1, their children = 2. Defaults to `2`; `0` or `1`
   * disables nesting project-wide. Read when a subagent session is built, so a
   * change applies to agents started after it.
   */
  maxSubagentDepth?: number;
  /**
   * Agent type substituted when a caller-supplied `subagent_type` doesn't
   * resolve to exactly one enabled agent (unknown, disabled, or ambiguous by
   * case). Omitted keeps the historical `general-purpose` fallback; a type name
   * routes those calls to that agent instead; `"none"` disables the fallback so
   * dispatch fails closed with an error naming the available types.
   *
   * The `fallbackSubagent` setting is permissive by default; a type name
   * routes those calls to that agent instead; `"none"` disables the fallback so
   * dispatch fails closed with an error naming the available types. Every
   * other value is an agent name, so a mistaken `"off"` fails loudly at
   * dispatch rather than meaning one thing here and another in the resolver.
   */
  fallbackSubagent?: string;
  /**
   * Whether this extension's tool results carry a `usage` field, so subagent
   * spend reaches the parent session's own accounting. Defaults to `false`.
   *
   * Subagents run in their own pi sessions, so by default the parent's footer,
   * statusline and `/cost` show only what the main model spent — a session that
   * delegated most of its work reads as nearly free. Pi folds
   * `toolResult.usage` into `getSessionStats()`, so attaching it makes those
   * surfaces count subagents too, under `/cost`'s "Tools/summaries" bucket.
   *
   * Off by default because it changes numbers the user may already be tracking
   * (a statusline reading session cost will step up), not because the numbers
   * are wrong.
   *
   * Three properties of what gets reported:
   *   - Tokens exclude `cacheRead`, for the reason in `usage.ts` — the parent's
   *     token total therefore rises by billed tokens only.
   *   - Cost is pi's own per-message `usage.cost.total`; we price nothing, and
   *     a model pi has no rates for contributes 0.
   *   - The context-window percentage is untouched. Pi derives it from assistant
   *     messages alone (`getContextUsage`), so a delegating session's context
   *     does not appear to fill up faster.
   */
  reportUsage?: boolean;
  /**
   * Whether the subagent surfaces show an estimated dollar cost next to their
   * token counts (widget, FleetView, conversation viewer, foreground results,
   * completion notifications). Defaults to `false`. Applied live.
   *
   * Rendered as `~$0.0042` — the tilde marks it as pi's reported estimate
   * rather than a billed figure, and it is omitted entirely when the model has
   * no pricing data, so a local model shows tokens and no dollars.
   *
   * Independent of `reportUsage`: this one is what a human reads, that one is
   * what the parent session counts.
   */
  showCost?: boolean;

  /**
   * Whether the widget's running rows name the model driving each agent and the
   * thinking level it is running at.
   *
   * Off by default, unlike the tool result and the conversation viewer, which
   * show the pair unconditionally: those have a line to themselves, while the
   * widget row already carries the description, turns, tool uses, tokens and
   * elapsed time, and every character it gains is one the description loses on a
   * narrow terminal.
   */
  showModel?: boolean;
  /**
   * Whether agents declared by installed pi packages load, and from which
   * packages. Defaults to `true`.
   *
   *   - `true`  — every package whose `package.json` declares `pi.subagents`
   *               (or the top-level `pi-subagents` key) contributes its agents.
   *   - `false` — none do.
   *   - list    — only packages matching an entry, compared case-insensitively
   *               against the unscoped short name (`@scope/foo` matches `foo`),
   *               the full package name, or the settings source string.
   *
   * On by default because installing is already the trust decision: pi executes
   * an installed package's `extensions/` and injects its `skills/` into the
   * system prompt with no further prompt, so a declared `.md` agent is strictly
   * less privileged than what the same package already runs. The gate exists for
   * users who want to narrow that anyway, not as a second install ritual.
   *
   * Package agents always load at the *lowest* precedence, below global and
   * project files, so a same-named local agent silently takes the name back.
   */
  packageAgents?: boolean | string[];
  /**
   * The same gate for workflow scripts declared by installed pi packages
   * (`pi.subagents.workflows`). Defaults to `true`.
   *
   * Deliberately separate from `packageAgents` rather than folded into it: an
   * agent is markdown we hand to a model, a workflow is `.js` we execute. Both
   * still sit below the package's own `extensions/`, which pi runs unsandboxed,
   * so the default matches — but a user who wants package agents without package
   * workflow scripts can have that without giving up either wholesale.
   *
   * No-op when `workflowsEnabled` is off: the tool is never registered, so there
   * is nothing to resolve a workflow name against.
   */
  packageWorkflows?: boolean | string[];
  /**
   * UI appearance style:
   * - `pi`: native Pi styling (edge-to-edge horizontal borders, no outer vertical side rails, themed footer).
   * - `claude`: Claude Code box styling (rounded corners `╭─╮`, outer `│` rails).
   * Defaults to `pi`.
   */
  uiStyle?: UIStyle;
  /**
   * How the conversation viewer renders a subagent transcript:
   * - `chat` (default): pi's main-screen message components — the same tree the
   *   main window renders, so transcripts look and stream like main-chat output.
   * - `compact`: the original flat transcript — `[User]` / `[Assistant]` labels,
   *   dim thinking previews, capped tool output, `───` separators.
   *
   * Read at render time via a getter, so toggling applies to an open viewer
   * without recreating it.
   */
  viewerStyle?: ViewerStyle;
  /**
   * Model providers whose append-mode subagents should inherit the uncut parent system
   * prompt (e.g. bridge providers like `claude-bridge` that require matching the parent's
   * exact assembled prompt to project it into another harness without harness leakage).
   *
   * For providers in this list, `ctx.getSystemPrompt()` is passed uncut. All other
   * providers receive `inheritableParentPrompt` (skills, model and cwd sections stripped so
   * the child session does not duplicate them).
   *
   * Defaults to `["claude-bridge"]`. Set to `[]` to force stripped prompts for all providers.
   */
  uncutPromptProviders?: string[];
  /**
   * Prompt-cache retention for subagent model calls: `none`, `short` (5 min on
   * Anthropic) or `long` (1 hour). Defaults to `inherit`, which leaves pi's
   * default — and its `PI_CACHE_RETENTION` environment variable — in charge.
   * An agent's `cache_retention:` frontmatter overrides it, and a request that
   * sets its own retention (compaction passes `none`) keeps it. The parent
   * session is never affected. Applies to agents started after a change.
   */
  cacheRetention?: CacheRetentionSetting;
}

/** Settings that exist only in subagents.json, not in the /agents menu snapshot. */
export interface SubagentsFileSettings extends SubagentsSettings {
  /**
   * How the model reaches this extension's tools: `direct` (default) or
   * `deferred`.
   *
   * `direct` declares `Agent` and `SubagentWorkflow` — schemas and all — on
   * every turn. `deferred` leaves them out of the default tool set; pi's
   * `tool_search` extension finds and activates one only on the turn it is
   * relevant. Measured savings are workload-dependent: a session that does
   * delegate pays a `tool_search` round trip, which can cost more than the
   * declaration it avoided.
   *
   * File-only because it is read once at tool registration: changing it takes
   * effect on the next pi session. Unlike a project-agent declaration, this is
   * not executable content, so a project file may set it.
   */
  toolExposure?: "direct" | "deferred";
  /**
   * Global-only policy extensions: handler-only extensions loaded into every
   * subagent session, isolated ones included. Removed from the settings that
   * `loadSettings` returns, and refused from a project file, so a project can
   * never weaken machine-level policy.
   */
  requiredExtensions?: string[];
}

export type ToolDescriptionMode = "full" | "compact" | "custom";

/** How the main model gets the `Agent` tool; see `SubagentsSettings.agentToolExposure`. */
export type AgentToolExposureMode = "on" | "off";

/** Setter hooks used by applySettings to wire persisted values into in-memory state. */
export interface SettingsAppliers {
  setMaxConcurrent: (n: number) => void;
  setMaxConcurrentForeground: (n: number) => void;
  setMaxConcurrentNested: (n: number) => void;
  setDefaultMaxTurns: (n: number) => void;
  setGraceTurns: (n: number) => void;
  setHeadlessWaitMinutes: (n: number) => void;
  setDefaultJoinMode: (mode: JoinMode) => void;
  setBackgroundByDefault: (b: boolean) => void;
  setSchedulingEnabled: (b: boolean) => void;
  setScopeModels: (enabled: boolean) => void;
  setStrictAgentFiles: (b: boolean) => void;
  setDisableDefaultAgents: (b: boolean) => void;
  setToolDescriptionMode: (mode: ToolDescriptionMode) => void;
  setWorkflowReference: (mode: "inline" | "skill") => void;
  setAgentToolExposure: (mode: AgentToolExposureMode) => void;
  setFleetView: (b: boolean) => void;
  setAgentMentions: (mode: AgentMentionMode) => void;
  setRememberAgents: (b: boolean) => void;
  setSessionLayout: (layout: SessionLayout) => void;
  setCacheRetention: (value: CacheRetentionSetting) => void;
  setOutputTranscript: (b: boolean) => void;
  setWorktreeIsolation: (b: boolean) => void;
  setWorktreeTimeoutSeconds: (seconds: number) => void;
  setWorkflowsEnabled: (b: boolean) => void;
  setMaxSubagentDepth: (n: number) => void;
  setFallbackSubagent: (v: string | undefined) => void;
  setReportUsage: (b: boolean) => void;
  setShowCost: (b: boolean) => void;
  setShowModel: (b: boolean) => void;
  setUIStyle: (style: UIStyle) => void;
  setViewerStyle: (style: ViewerStyle) => void;
  setPackageAgents: (gate: boolean | string[]) => void;
  setPackageWorkflows: (gate: boolean | string[]) => void;
  setUncutPromptProviders: (providers: string[]) => void;
}

/** Emit callback — a subset of `pi.events.emit` to keep helpers testable. */
export type SettingsEmit = (event: string, payload: unknown) => void;

const VALID_JOIN_MODES: ReadonlySet<string> = new Set<JoinMode>(["async", "group", "smart"]);
const VALID_TOOL_DESCRIPTION_MODES: ReadonlySet<string> = new Set<ToolDescriptionMode>(["full", "compact", "custom"]);
const VALID_AGENT_MENTION_MODES: ReadonlySet<string> = new Set<AgentMentionMode>(["model", "direct", "off"]);
const VALID_UI_STYLES: ReadonlySet<string> = new Set<UIStyle>(["pi", "claude"]);
const VALID_VIEWER_STYLES: ReadonlySet<string> = new Set<ViewerStyle>(["chat", "compact"]);
const VALID_AGENT_TOOL_EXPOSURE_MODES: ReadonlySet<string> = new Set<AgentToolExposureMode>(["on", "off"]);
const VALID_CACHE_RETENTION: ReadonlySet<string> = new Set<CacheRetentionSetting>(["inherit", "none", "short", "long"]);
const VALID_TOOL_EXPOSURE: ReadonlySet<string> = new Set(["direct", "deferred"]);
const VALID_WORKFLOW_REFERENCE: ReadonlySet<string> = new Set(["inline", "skill"]);
const VALID_SESSION_LAYOUT: ReadonlySet<string> = new Set<SessionLayout>(["per-parent", "flat"]);

// Sanity ceilings — prevent hand-edited configs from asking for values that
// make no operational sense (e.g. 1e6 concurrent subagents). Permissive enough
// that any realistic power-user setting passes through.
const MAX_CONCURRENT_CEILING = 1024;
const MAX_TURNS_CEILING = 10_000;
const GRACE_TURNS_CEILING = 1_000;
const SUBAGENT_DEPTH_CEILING = 16;
/** Upper bound for `headlessWaitMinutes`: one day. */
export const MAX_HEADLESS_WAIT_MINUTES = 24 * 60;

/**
 * Normalize a package gate: a boolean passes through, an array is trimmed to its
 * non-empty string entries, a bare string becomes a one-entry allowlist, and
 * anything else is dropped.
 *
 * The two coercions exist for the same reason: this setting's default is `true`,
 * so *dropping* a malformed value silently admits every package — the opposite
 * of what someone narrowing the gate meant. So an array that trims to empty is
 * kept as `[]` (matching nothing, like `false`) rather than dropped, and
 * `"my-package"` — the obvious typo for a one-entry list — is read as
 * `["my-package"]` rather than widened to everything.
 */
function sanitizePackageGate(val: unknown): boolean | string[] | undefined {
  if (typeof val === "boolean") return val;
  if (typeof val === "string") return val.trim() ? [val.trim()] : [];
  if (!Array.isArray(val)) return undefined;
  return val.filter((e): e is string => typeof e === "string").map(e => e.trim()).filter(Boolean);
}

/** Settings whose value is an integer, for the typed `sanitize` helpers. */
type IntegerKey = {
  [K in keyof SubagentsFileSettings]-?: NonNullable<SubagentsFileSettings[K]> extends number ? K : never;
}[keyof SubagentsFileSettings];

/** Settings whose value is a boolean. */
type BooleanKey = {
  [K in keyof SubagentsFileSettings]-?: NonNullable<SubagentsFileSettings[K]> extends boolean ? K : never;
}[keyof SubagentsFileSettings];

/** Copy an integer setting between `min` and `max` (inclusive); anything else is dropped. */
function assignInteger(out: SubagentsFileSettings, raw: Record<string, unknown>, key: IntegerKey, min: number, max: number): void {
  const value = raw[key];
  if (typeof value === "number" && Number.isInteger(value) && value >= min && value <= max) out[key] = value;
}

function assignBoolean(out: SubagentsFileSettings, raw: Record<string, unknown>, key: BooleanKey): void {
  if (typeof raw[key] === "boolean") out[key] = raw[key];
}

function oneOf<T extends string>(value: unknown, allowed: ReadonlySet<string>): T | undefined {
  return typeof value === "string" && allowed.has(value) ? (value as T) : undefined;
}

/** Drop fields that don't match the expected shape. Silent — garbage becomes absent. */
function sanitize(raw: unknown): SubagentsFileSettings {
  if (!raw || typeof raw !== "object") return {};
  const r = raw as Record<string, unknown>;
  const out: SubagentsFileSettings = {};
  if (Array.isArray(r.requiredExtensions)
    && r.requiredExtensions.every((entry) => typeof entry === "string" && entry.trim())
  ) {
    out.requiredExtensions = [...new Set(r.requiredExtensions.map((entry) => (entry as string).trim()))];
  }
  const cacheRetention = oneOf<CacheRetentionSetting>(r.cacheRetention, VALID_CACHE_RETENTION);
  if (cacheRetention !== undefined) out.cacheRetention = cacheRetention;
  const toolExposure = oneOf<"direct" | "deferred">(r.toolExposure, VALID_TOOL_EXPOSURE);
  if (toolExposure !== undefined) out.toolExposure = toolExposure;
  assignInteger(out, r, "maxConcurrent", 1, MAX_CONCURRENT_CEILING);
  // Floor 0, not 1 like maxConcurrent above: 0 is the documented "unlimited"
  // value and the default, so dropping it would silently be unrepresentable.
  assignInteger(out, r, "maxConcurrentForeground", 0, MAX_CONCURRENT_CEILING);
  // Floor 0 for the same reason: 0 is the documented "unlimited".
  assignInteger(out, r, "maxConcurrentNested", 0, MAX_CONCURRENT_CEILING);
  assignInteger(out, r, "defaultMaxTurns", 0, MAX_TURNS_CEILING);
  assignInteger(out, r, "graceTurns", 1, GRACE_TURNS_CEILING);
  assignInteger(out, r, "headlessWaitMinutes", 0, MAX_HEADLESS_WAIT_MINUTES);
  assignInteger(out, r, "maxSubagentDepth", 0, SUBAGENT_DEPTH_CEILING);
  assignInteger(out, r, "worktreeTimeoutSeconds", MIN_WORKTREE_TIMEOUT_SECONDS, MAX_WORKTREE_TIMEOUT_SECONDS);
  const defaultJoinMode = oneOf<JoinMode>(r.defaultJoinMode, VALID_JOIN_MODES);
  if (defaultJoinMode !== undefined) out.defaultJoinMode = defaultJoinMode;
  assignBoolean(out, r, "backgroundByDefault");
  assignBoolean(out, r, "schedulingEnabled");
  assignBoolean(out, r, "scopeModels");
  assignBoolean(out, r, "strictAgentFiles");
  assignBoolean(out, r, "disableDefaultAgents");
  const toolDescriptionMode = oneOf<ToolDescriptionMode>(r.toolDescriptionMode, VALID_TOOL_DESCRIPTION_MODES);
  if (toolDescriptionMode !== undefined) out.toolDescriptionMode = toolDescriptionMode;
  const workflowReference = oneOf<"inline" | "skill">(r.workflowReference, VALID_WORKFLOW_REFERENCE);
  if (workflowReference !== undefined) out.workflowReference = workflowReference;
  const agentToolExposure = oneOf<AgentToolExposureMode>(r.agentToolExposure, VALID_AGENT_TOOL_EXPOSURE_MODES);
  if (agentToolExposure !== undefined) out.agentToolExposure = agentToolExposure;
  assignBoolean(out, r, "fleetView");
  const agentMentions = oneOf<AgentMentionMode>(r.agentMentions, VALID_AGENT_MENTION_MODES);
  if (agentMentions !== undefined) out.agentMentions = agentMentions;
  assignBoolean(out, r, "rememberAgents");
  const sessionLayout = oneOf<SessionLayout>(r.sessionLayout, VALID_SESSION_LAYOUT);
  if (sessionLayout !== undefined) out.sessionLayout = sessionLayout;
  assignBoolean(out, r, "outputTranscript");
  assignBoolean(out, r, "worktreeIsolation");
  assignBoolean(out, r, "reportUsage");
  assignBoolean(out, r, "showCost");
  assignBoolean(out, r, "showModel");
  const uiStyle = oneOf<UIStyle>(r.uiStyle, VALID_UI_STYLES);
  if (uiStyle !== undefined) out.uiStyle = uiStyle;
  const viewerStyle = oneOf<ViewerStyle>(r.viewerStyle, VALID_VIEWER_STYLES);
  if (viewerStyle !== undefined) out.viewerStyle = viewerStyle;
  assignBoolean(out, r, "workflowsEnabled");
  const packageAgents = sanitizePackageGate(r.packageAgents);
  if (packageAgents !== undefined) out.packageAgents = packageAgents;
  const packageWorkflows = sanitizePackageGate(r.packageWorkflows);
  if (packageWorkflows !== undefined) out.packageWorkflows = packageWorkflows;
  if (Array.isArray(r.uncutPromptProviders)) {
    out.uncutPromptProviders = r.uncutPromptProviders
      .filter((e): e is string => typeof e === "string")
      .map((e) => e.trim())
      .filter(Boolean);
  } else if (typeof r.uncutPromptProviders === "string") {
    out.uncutPromptProviders = r.uncutPromptProviders.trim() ? [r.uncutPromptProviders.trim()] : [];
  }
  if (typeof r.fallbackSubagent === "string" && r.fallbackSubagent.trim()) {
    out.fallbackSubagent = r.fallbackSubagent.trim();
  }
  return out;
}

function globalPath(agentDir: string = getAgentDir()): string {
  return join(agentDir, "subagents.json");
}

function projectPath(cwd: string): string {
  return join(cwd, ".pi", "subagents.json");
}

/**
 * Read a settings file. Missing file is silent (returns `{}`). A file that
 * exists but can't be read or parsed emits a warning to stderr so users aren't
 * silently reverted to defaults — and still returns `{}` so startup proceeds.
 */
function readSettingsFile(path: string): SubagentsFileSettings {
  let text: string;
  try {
    text = readFileSync(path, "utf-8");
  } catch (err) {
    if (errorCode(err) === "ENOENT") return {};
    warnUnreadableSettings(path, err);
    return {};
  }
  try {
    return sanitize(JSON.parse(text));
  } catch (err) {
    warnUnreadableSettings(path, err);
    return {};
  }
}

function warnUnreadableSettings(path: string, err: unknown): void {
  const reason = err instanceof Error ? err.message : String(err);
  console.warn(`[pi-subagents-hub] Ignoring malformed settings at ${path}: ${reason}`);
}

/** Load merged settings: global provides defaults, project overrides. */
export function loadSettings(cwd: string = process.cwd()): SubagentsFileSettings {
  const global = readSettingsFile(globalPath());
  const project = readSettingsFile(projectPath(cwd));
  // Global-only policy surface: never merged into ordinary settings, so neither
  // the menu nor a project file can influence it.
  delete global.requiredExtensions;
  delete project.requiredExtensions;
  return { ...global, ...project };
}

/** The last parse of the global file's `requiredExtensions`, keyed on the file's stat. */
let requiredExtensionsCache: { path: string; mtimeMs: number; size: number; entries: string[] } | undefined;

/**
 * Read the global-only required extension list. Any malformed global file or
 * invalid entry throws: policy enforcement that cannot be proven must stop the
 * spawn rather than silently run without it. The runner asks on every spawn,
 * so the parse is memoized on the file's mtime and size — one stat per spawn.
 */
function readRequiredExtensions(path: string): string[] {
  let stat: Stats;
  try {
    stat = statSync(path);
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      requiredExtensionsCache = undefined;
      return [];
    }
    throw new Error(`Cannot enforce required subagent extensions from ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const cached = requiredExtensionsCache;
  if (cached !== undefined && cached.path === path && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return [...cached.entries];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf-8"));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Cannot enforce required subagent extensions from ${path}: ${reason}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Cannot enforce required subagent extensions: ${path} must contain an object`);
  }
  const value = (parsed as Record<string, unknown>).requiredExtensions;
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string" || !entry.trim())) {
    throw new Error(`Cannot enforce required subagent extensions: ${path}.requiredExtensions must contain non-empty strings`);
  }
  const entries = [...new Set(value as string[])];
  requiredExtensionsCache = { path, mtimeMs: stat.mtimeMs, size: stat.size, entries };
  return [...entries];
}

/** Resolve globally required extension paths relative to the Pi agent directory. */
export function loadRequiredExtensionPaths(agentDir: string = getAgentDir()): string[] {
  return readRequiredExtensions(globalPath(agentDir)).map((entry) => {
    if (entry === "~" || entry.startsWith("~/")) return join(homedir(), entry.slice(2));
    return isAbsolute(entry) ? entry : join(agentDir, entry);
  });
}

/**
 * Persist settings. Writes the project file when the project already has
 * one; otherwise writes the global file, so changing a setting in
 * /agents → Settings does not create `.pi/subagents.json` in whatever repo
 * the user happens to be in (#391). The caller passes the complete current
 * snapshot, which replaces the target file's contents.
 * Returns `true` on success, `false` if the write (or mkdir) failed so the
 * caller can surface a warning — persistence isn't fatal but isn't silent.
 */
export function saveSettings(s: SubagentsSettings, cwd: string = process.cwd()): boolean {
  const project = projectPath(cwd);
  const path = existsSync(project) ? project : globalPath();
  try {
    // The menu snapshot has no row for file-only settings; carry them over so
    // changing an ordinary setting cannot silently drop them. A malformed file
    // has nothing to carry (and must not turn the write into a failure).
    let fileOnly: Pick<SubagentsFileSettings, "requiredExtensions" | "toolExposure"> = {};
    try {
      if (existsSync(path)) {
        const existing = sanitize(JSON.parse(readFileSync(path, "utf-8")));
        fileOnly = {
          ...(existing.requiredExtensions !== undefined ? { requiredExtensions: existing.requiredExtensions } : {}),
          ...(existing.toolExposure !== undefined ? { toolExposure: existing.toolExposure } : {}),
        };
      }
    } catch { /* malformed file: write the snapshot as-is */ }
    const payload = { ...s, ...fileOnly };
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(payload, null, 2), "utf-8");
    return true;
  } catch {
    return false;
  }
}

/** Apply persisted settings to the in-memory state via caller-supplied setters. */
export function applySettings(s: SubagentsSettings, appliers: SettingsAppliers): void {
  if (typeof s.maxConcurrent === "number") appliers.setMaxConcurrent(s.maxConcurrent);
  if (typeof s.maxConcurrentForeground === "number") {
    appliers.setMaxConcurrentForeground(s.maxConcurrentForeground);
  }
  if (typeof s.maxConcurrentNested === "number") appliers.setMaxConcurrentNested(s.maxConcurrentNested);
  if (typeof s.defaultMaxTurns === "number") appliers.setDefaultMaxTurns(s.defaultMaxTurns);
  if (typeof s.graceTurns === "number") appliers.setGraceTurns(s.graceTurns);
  if (typeof s.headlessWaitMinutes === "number") appliers.setHeadlessWaitMinutes(s.headlessWaitMinutes);
  if (typeof s.maxSubagentDepth === "number") appliers.setMaxSubagentDepth(s.maxSubagentDepth);
  if (typeof s.fallbackSubagent === "string") appliers.setFallbackSubagent(s.fallbackSubagent);
  if (s.defaultJoinMode) appliers.setDefaultJoinMode(s.defaultJoinMode);
  if (typeof s.backgroundByDefault === "boolean") appliers.setBackgroundByDefault(s.backgroundByDefault);
  if (typeof s.schedulingEnabled === "boolean") appliers.setSchedulingEnabled(s.schedulingEnabled);
  if (typeof s.scopeModels === "boolean") appliers.setScopeModels(s.scopeModels);
  if (typeof s.strictAgentFiles === "boolean") appliers.setStrictAgentFiles(s.strictAgentFiles);
  if (typeof s.disableDefaultAgents === "boolean") appliers.setDisableDefaultAgents(s.disableDefaultAgents);
  if (s.toolDescriptionMode) appliers.setToolDescriptionMode(s.toolDescriptionMode);
  if (s.workflowReference) appliers.setWorkflowReference(s.workflowReference);
  if (s.agentToolExposure) appliers.setAgentToolExposure(s.agentToolExposure);
  if (typeof s.fleetView === "boolean") appliers.setFleetView(s.fleetView);
  if (s.agentMentions) appliers.setAgentMentions(s.agentMentions);
  if (typeof s.rememberAgents === "boolean") appliers.setRememberAgents(s.rememberAgents);
  if (s.sessionLayout) appliers.setSessionLayout(s.sessionLayout);
  if (s.cacheRetention) appliers.setCacheRetention(s.cacheRetention);
  if (typeof s.outputTranscript === "boolean") appliers.setOutputTranscript(s.outputTranscript);
  if (typeof s.worktreeIsolation === "boolean") appliers.setWorktreeIsolation(s.worktreeIsolation);
  if (typeof s.worktreeTimeoutSeconds === "number") {
    appliers.setWorktreeTimeoutSeconds(s.worktreeTimeoutSeconds);
  }
  if (typeof s.reportUsage === "boolean") appliers.setReportUsage(s.reportUsage);
  if (typeof s.showCost === "boolean") appliers.setShowCost(s.showCost);
  if (typeof s.showModel === "boolean") appliers.setShowModel(s.showModel);
  if (s.uiStyle) appliers.setUIStyle(s.uiStyle);
  if (s.viewerStyle) appliers.setViewerStyle(s.viewerStyle);
  if (typeof s.workflowsEnabled === "boolean") appliers.setWorkflowsEnabled(s.workflowsEnabled);
  if (s.packageAgents !== undefined) appliers.setPackageAgents(s.packageAgents);
  if (s.packageWorkflows !== undefined) appliers.setPackageWorkflows(s.packageWorkflows);
  if (s.uncutPromptProviders !== undefined) appliers.setUncutPromptProviders(s.uncutPromptProviders);
}

/**
 * Format the user-facing toast for a settings mutation. Pure function —
 * routes the success/failure of `saveSettings` into the right message + level
 * so the UI layer (index.ts) stays a thin wire between input and notification.
 */
export function persistToastFor(
  successMsg: string,
  persisted: boolean,
): { message: string; level: "info" | "warning" } {
  return persisted
    ? { message: successMsg, level: "info" }
    : { message: `${successMsg} (session only; failed to persist)`, level: "warning" };
}

/**
 * Load merged settings, apply them to in-memory state, and emit the
 * `subagents:settings_loaded` lifecycle event. Returns the loaded settings so
 * callers can log/inspect. Extension init wires this once.
 */
export function applyAndEmitLoaded(
  appliers: SettingsAppliers,
  emit: SettingsEmit,
  cwd: string = process.cwd(),
): SubagentsSettings {
  const settings = loadSettings(cwd);
  applySettings(settings, appliers);
  emit("subagents:settings_loaded", { settings });
  return settings;
}

/**
 * Persist a settings snapshot, emit the `subagents:settings_changed` event
 * (regardless of persist outcome so listeners see the in-memory change), and
 * return the toast the UI should display. Event payload carries the `persisted`
 * flag so listeners can react to write failures.
 */
export function saveAndEmitChanged(
  snapshot: SubagentsSettings,
  successMsg: string,
  emit: SettingsEmit,
  cwd: string = process.cwd(),
): { message: string; level: "info" | "warning" } {
  const persisted = saveSettings(snapshot, cwd);
  emit("subagents:settings_changed", { settings: snapshot, persisted });
  return persistToastFor(successMsg, persisted);
}

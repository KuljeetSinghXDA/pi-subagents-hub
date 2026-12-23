/**
 * conversation-viewer.ts — Live conversation pane for viewing agent sessions.
 *
 * Displays a scrollable, live-updating view of an agent's conversation.
 * Subscribes to session events for real-time streaming updates.
 *
 * The viewer is embedded: its host (the agent hub's transcript pages) draws
 * the window frame, identity block and footer band, drives its height through
 * `viewportRows`, and intercepts the keys the viewer does not handle through
 * `onUnhandledKey`. The viewer renders content rows only, plus the steer
 * composer while it is open.
 */

import {
  type AgentSession,
  AssistantMessageComponent,
  BashExecutionComponent,
  ToolExecutionComponent,
  UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import {
  type Component,
  type Focusable,
  Input,
  type MarkdownTheme,
  matchesKey,
  type TUI,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { extractText } from "../context.js";
import type { AgentRecord } from "../types.js";
import type { AgentActivity, Theme } from "./agent-widget.js";
import { computeViewportHeight, getViewerStyleOption } from "./viewer/viewer-chrome.js";
import {
  buildCompactTranscript,
  type CompactRenderState,
  createCompactRenderState,
} from "./viewer/viewer-compact.js";
import {
  buildTranscript,
  computeLastMessageSignature,
  stripShellZones,
  type TranscriptBuild,
} from "./viewer/viewer-content.js";
import {
  type EmbeddedViewerHost,
  loadBuiltinRenderers,
  resolveMarkdownTheme,
  type ToolRenderers,
  type ViewerBackgroundAction,
} from "./viewer/viewer-types.js";
import { createViewerKeys, type ViewerKeybindings, type ViewerKeys } from "./viewer-keys.js";

export * from "./viewer/viewer-types.js";

export class ConversationViewer implements Component, Focusable {
  private scrollOffset = 0;
  private autoScroll = true;
  focused = false;
  private unsubscribe: (() => void) | undefined;
  private lastInnerW = 0;
  private closed = false;
  private bandState: { lines: number; percent: number } | undefined;
  private expanded = false;
  private keys: ViewerKeys;
  private composer: Input | undefined;
  private sending = false;
  private steerError: string | undefined;

  get composing(): boolean {
    return this.composer !== undefined;
  }
  private readonly markdownTheme: MarkdownTheme;
  private readonly assistantComponents = new WeakMap<object, AssistantMessageComponent>();
  private readonly userComponents = new WeakMap<object, UserMessageComponent>();
  private readonly bashComponentsByMsg = new WeakMap<object, BashExecutionComponent>();
  private readonly toolComponentsByCall = new WeakMap<object, ToolExecutionComponent>();
  private readonly toolFeeds = new WeakMap<object, { final: boolean; partial: string | undefined }>();
  private toolComponents: ToolExecutionComponent[] = [];
  private bashComponents: BashExecutionComponent[] = [];
  private readonly partials = new Map<string, string>();
  private static readonly PARTIAL_CAP = 100_000;
  private contentCache: { key: string; lines: string[] } | undefined;
  private contentDirty = true;
  private builtinRenderers: Record<string, ToolRenderers> | undefined;
  private readonly compactState: CompactRenderState = createCompactRenderState();

  constructor(
    private tui: TUI,
    private session: AgentSession,
    private record: AgentRecord,
    private activity: AgentActivity | undefined,
    private theme: Theme,
    private host: EmbeddedViewerHost,
    keybindings?: ViewerKeybindings,
    private onSteer?: (message: string) => Promise<boolean>,
    private onBackground?: ViewerBackgroundAction,
  ) {
    this.markdownTheme = resolveMarkdownTheme(theme);
    this.keys = createViewerKeys(keybindings);

    void loadBuiltinRenderers().then(renderers => {
      if (renderers && !this.closed) {
        this.builtinRenderers = renderers;
        this.contentDirty = true;
        this.tui.requestRender();
      }
    });

    this.unsubscribe = session.subscribe(event => {
      if (this.closed) return;
      this.contentDirty = true;
      if (event.type === "tool_execution_update") {
        const content = (event.partialResult as { content?: unknown } | undefined)?.content;
        const text = Array.isArray(content) ? extractText(content as any) : "";
        this.partials.set(event.toolCallId, text.length > ConversationViewer.PARTIAL_CAP ? text.slice(-ConversationViewer.PARTIAL_CAP) : text);
      } else if (event.type === "tool_execution_end") {
        this.partials.delete(event.toolCallId);
      }
      this.tui.requestRender();
    });
  }

  handleInput(data: string): void {
    if (this.closed) return;
    if (this.composer) {
      // A steer can hang. Keep a way out of the composer that does not cancel
      // the in-flight steer: Esc/Ctrl+C dismiss the composer and leave
      // `sending` set, so Enter cannot start a second steer until it settles.
      if (this.sending) {
        if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
          this.composer = undefined;
          this.tui.requestRender();
        }
        return;
      }
      this.composer.handleInput(data);
      this.tui.requestRender();
      return;
    }

    if (this.host.onUnhandledKey?.(data)) {
      this.tui.requestRender();
      return;
    }

    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c") || matchesKey(data, "q")) {
      this.host.onBack();
      return;
    }

    if (matchesKey(data, "enter") && this.canSteer()) {
      this.openComposer();
      return;
    }

    if (matchesKey(data, "b") && this.canSendToBackground()) {
      this.onBackground?.send();
      this.tui.requestRender();
      return;
    }

    if (this.keys.expand(data)) {
      this.expanded = !this.expanded;
      for (const comp of this.toolComponents) comp.setExpanded(this.expanded);
      for (const comp of this.bashComponents) comp.setExpanded(this.expanded);
      this.contentDirty = true;
      this.tui.requestRender();
      return;
    }

    const totalLines = this.buildContentLines(this.lastInnerW).length;
    const viewportHeight = this.viewportHeight();
    const maxScroll = Math.max(0, totalLines - viewportHeight);

    if (this.keys.scrollUp(data)) {
      this.scrollOffset = Math.max(0, this.scrollOffset - 1);
      this.autoScroll = this.scrollOffset >= maxScroll;
    } else if (this.keys.scrollDown(data)) {
      this.scrollOffset = Math.min(maxScroll, this.scrollOffset + 1);
      this.autoScroll = this.scrollOffset >= maxScroll;
    } else if (this.keys.pageUp(data)) {
      this.scrollOffset = Math.max(0, this.scrollOffset - viewportHeight);
      this.autoScroll = false;
    } else if (this.keys.pageDown(data)) {
      this.scrollOffset = Math.min(maxScroll, this.scrollOffset + viewportHeight);
      this.autoScroll = this.scrollOffset >= maxScroll;
    } else if (this.keys.top(data) || matchesKey(data, "home")) {
      this.scrollOffset = 0;
      this.autoScroll = false;
    } else if (this.keys.bottom(data) || matchesKey(data, "end")) {
      this.scrollOffset = maxScroll;
      this.autoScroll = true;
    }
  }

  render(width: number): string[] {
    if (width < 6) return [];
    const innerW = width;
    this.lastInnerW = innerW;
    const th = this.theme;
    const lines: string[] = [];

    const pad = (s: string, len: number) => {
      const vis = visibleWidth(s);
      return s + " ".repeat(Math.max(0, len - vis));
    };
    const row = (content: string): string => truncateToWidth(pad(content, innerW), innerW, "...", true);

    const contentLines = this.buildContentLines(innerW);
    const viewportHeight = this.viewportHeight();
    const maxScroll = Math.max(0, contentLines.length - viewportHeight);
    if (this.autoScroll) this.scrollOffset = maxScroll;

    const visibleStart = Math.min(this.scrollOffset, maxScroll);
    const readout = contentLines.length <= viewportHeight
      ? 100
      : Math.round(((visibleStart + viewportHeight) / contentLines.length) * 100);
    this.bandState = { lines: contentLines.length, percent: readout };
    const visible = contentLines.slice(visibleStart, visibleStart + viewportHeight);

    for (let i = 0; i < viewportHeight; i++) lines.push(row(visible[i] ?? ""));

    if (this.composer) {
      this.composer.focused = this.focused;
      lines.push(row(this.composer.render(innerW)[0] ?? ""));
      const composeHint = th.fg("dim", this.sending ? "Esc cancel" : "Enter send · Esc cancel");
      const composeLeft = this.steerError
        ? th.fg("error", `Failed to send: ${this.steerError}`)
        : th.fg("accent", this.sending ? "Sending…" : "✎ steer");
      const composeGap = Math.max(1, innerW - visibleWidth(composeLeft) - visibleWidth(composeHint));
      lines.push(row(composeLeft + " ".repeat(composeGap) + composeHint));
    }
    return lines;
  }

  private canSteer(): boolean {
    return !!this.onSteer && !this.sending && (this.record.status === "running" || this.record.status === "queued");
  }

  private canSendToBackground(): boolean {
    return this.onBackground?.available() === true;
  }

  private openComposer(): void {
    const input = new Input();
    input.focused = true;
    this.steerError = undefined;
    input.onSubmit = async (value: string) => {
      const message = value.trim();
      if (!message) {
        this.composer = undefined;
        this.tui.requestRender();
        return;
      }
      this.sending = true;
      this.steerError = undefined;
      this.tui.requestRender();
      try {
        if (!await this.onSteer?.(message)) throw new Error("Agent is not running");
        // Esc can close the composer/viewer while the steer is in flight; a
        // late resolution must not write to the disposed component.
        if (!this.closed) this.composer = undefined;
      } catch (err) {
        if (!this.closed) this.steerError = err instanceof Error ? err.message : String(err);
      } finally {
        this.sending = false;
        if (!this.closed) this.tui.requestRender();
      }
    };
    input.onEscape = () => {
      this.composer = undefined;
      this.tui.requestRender();
    };
    this.composer = input;
    this.tui.requestRender();
  }

  invalidate(): void {}

  scrollBy(delta: number): boolean {
    if (!Number.isFinite(delta) || delta === 0 || this.composer) return false;
    const totalLines = this.buildContentLines(this.lastInnerW).length;
    const viewportHeight = this.viewportHeight();
    const maxScroll = Math.max(0, totalLines - viewportHeight);
    const next = Math.min(maxScroll, Math.max(0, this.scrollOffset + delta));
    if (next === this.scrollOffset) return false;
    this.scrollOffset = next;
    this.autoScroll = this.scrollOffset >= maxScroll;
    return true;
  }

  bandReadout(): { text: string; expanded: boolean } {
    const band = this.bandState;
    return {
      text: band ? `${band.lines} lines · ${band.percent}%` : "",
      expanded: this.expanded,
    };
  }

  dispose(): void {
    this.closed = true;
    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = undefined;
    }
  }

  private viewportHeight(): number {
    return computeViewportHeight(this.host, this.composing);
  }

  private buildContentLines(width: number): string[] {
    if (width <= 0) return [];

    const viewerStyle = getViewerStyleOption(this.host);
    const key = `${width}|${viewerStyle}|${this.record.status}|${this.session.messages.length}|${computeLastMessageSignature(this.session)}`;
    if (!this.contentDirty && this.contentCache?.key === key) {
      return this.contentCache.lines;
    }

    let lines: string[];
    if (viewerStyle === "compact") {
      lines = buildCompactTranscript(width, {
        session: this.session,
        record: this.record,
        activity: this.activity,
        theme: this.theme,
        markdownTheme: this.markdownTheme,
        partials: this.partials,
        builtinRenderers: this.builtinRenderers,
        expanded: this.expanded,
        invalidate: () => {
          this.contentDirty = true;
          this.tui.requestRender();
        },
        state: this.compactState,
      }).map(stripShellZones);
    } else {
      const build: TranscriptBuild = buildTranscript({
        tui: this.tui,
        session: this.session,
        record: this.record,
        activity: this.activity,
        theme: this.theme,
        markdownTheme: this.markdownTheme,
        partials: this.partials,
        builtinRenderers: this.builtinRenderers,
        expanded: this.expanded,
        invalidate: () => {
          this.contentDirty = true;
          this.tui.requestRender();
        },
        assistantComponents: this.assistantComponents,
        userComponents: this.userComponents,
        bashComponents: this.bashComponentsByMsg,
        toolComponents: this.toolComponentsByCall,
        toolFeeds: this.toolFeeds,
      });
      this.toolComponents = build.toolComponents;
      this.bashComponents = build.bashComponents;
      lines = build.container.render(width).map(stripShellZones);
    }
    this.contentCache = { key, lines };
    this.contentDirty = false;
    return lines;
  }
}

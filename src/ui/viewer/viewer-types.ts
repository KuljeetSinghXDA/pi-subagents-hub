/**
 * viewer-types.ts — Types, interfaces, constants, and theme/renderer resolution for ConversationViewer.
 */

import { readFile, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import type { MarkdownTheme } from "@earendil-works/pi-tui";
import type { ViewerStyle } from "../../types.js";
import type { Theme } from "../agent-widget.js";

/** Rows the composer spends: its input row and its `Enter send · Esc cancel` hint. */
export const COMPOSER_ROWS = 2;

/** The `b` affordance: whether this run can be handed to the background now, and the handoff. */
export interface ViewerBackgroundAction {
  available(): boolean;
  send(): void;
}

/**
 * What the host surface (the agent hub's transcript pages) supplies to the
 * embedded viewer. The viewer draws content rows only — the host owns the
 * window frame, the identity block and the footer band, drives the viewer's
 * height, and intercepts keys the viewer itself does not handle.
 */
export interface EmbeddedViewerHost {
  /**
   * Content rows the host has left for this viewer. A function is re-read on
   * every render, so a viewport that changes with the host's layout (the hub's
   * stacked panes, its popup ↔ full-screen toggle) drags the viewer along.
   */
  viewportRows: number | (() => number);
  /** Esc/Ctrl+C/Q return to the parent surface instead of closing the viewer. */
  onBack: () => void;
  /**
   * Transcript rendering (the `viewerStyle` setting):
   * - "chat": pi's main-screen message components — the same tree the main
   *   window renders. The default.
   * - "compact": the original flat transcript — `[User]` / `[Assistant]`
   *   labels, dim thinking previews, capped tool output, `───` separators.
   * A function is re-read on every render, so a settings change reaches an
   * open viewer without recreating it.
   */
  viewerStyle?: ViewerStyle | (() => ViewerStyle);
  /**
   * Called for every key the viewer itself does not handle (after the composer,
   * which always wins while open). Return `true` to consume the key — this is
   * how the hub binds `f` without forking the viewer's key map.
   */
  onUnhandledKey?: (data: string) => boolean;
}

/**
 * Tool renderers, as merged onto a definition: the loose shape the viewer passes
 * to `ToolExecutionComponent` (pi's own adds `renderShell`).
 */
export interface ToolRenderers {
  renderShell?: unknown;
  renderCall?: (args: any, theme: any, context: any) => unknown;
  renderResult?: (result: any, options: any, theme: any, context: any) => unknown;
}

/**
 * Pi's own Markdown theme when this process has one, else a theme built from the
 * viewer's `Theme`.
 */
export function resolveMarkdownTheme(th: Theme): MarkdownTheme {
  try {
    const piTheme = getMarkdownTheme();
    piTheme.heading("probe");
    return piTheme;
  } catch {
    return fallbackMarkdownTheme(th);
  }
}

/**
 * `Theme` carries only `fg` and `bold`, so the three remaining styles are
 * written as raw SGR.
 */
export function fallbackMarkdownTheme(th: Theme): MarkdownTheme {
  const sgr = (on: number, off: number) => (text: string) => `\x1b[${on}m${text}\x1b[${off}m`;
  return {
    heading: text => th.bold(th.fg("accent", text)),
    link: text => th.fg("accent", text),
    linkUrl: text => th.fg("muted", text),
    code: text => th.fg("muted", text),
    codeBlock: text => th.fg("muted", text),
    codeBlockBorder: text => th.fg("dim", text),
    quote: text => th.fg("muted", text),
    quoteBorder: text => th.fg("dim", text),
    hr: text => th.fg("dim", text),
    listBullet: text => th.fg("accent", text),
    bold: text => th.bold(text),
    italic: sgr(3, 23),
    underline: sgr(4, 24),
    strikethrough: sgr(9, 29),
  };
}

let builtinRenderersPromise: Promise<Record<string, ToolRenderers> | undefined> | undefined;

/**
 * pi's built-in tool renderers (diffs, syntax-highlighted reads, command
 * blocks…) live in an internal module that the package's exports map does not
 * expose — the main window merges them over tool definitions at render time.
 */
export function loadBuiltinRenderers(): Promise<Record<string, ToolRenderers> | undefined> {
  builtinRenderersPromise ??= (async () => {
    try {
      const entry = process.argv[1];
      if (!entry) return undefined;
      let dir = dirname(await realpath(resolve(entry)));
      for (let i = 0; i < 10; i++) {
        try {
          const pkg = JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
          if (pkg?.name === "@earendil-works/pi-coding-agent") {
            const rendererPath = pathToFileURL(join(dir, "dist", "core", "tools", "renderers", "index.js")).href;
            const mod = await import(rendererPath);
            const all = mod?.createAllToolRenderers?.();
            return typeof all === "object" && all ? (all as Record<string, ToolRenderers>) : undefined;
          }
        } catch {
          // no package.json here — keep walking up
        }
        const parent = dirname(dir);
        if (parent === dir) return undefined;
        dir = parent;
      }
      return undefined;
    } catch {
      return undefined;
    }
  })();
  return builtinRenderersPromise;
}

/**
 * viewer-chrome.ts — Render style and viewport layout calculations for ConversationViewer.
 */

import type { ViewerStyle } from "../../types.js";
import { COMPOSER_ROWS, type EmbeddedViewerHost } from "./viewer-types.js";

export function getViewerStyleOption(host: EmbeddedViewerHost): ViewerStyle {
  const style = host.viewerStyle;
  return typeof style === "function" ? style() : (style ?? "chat");
}

export function computeViewportHeight(host: EmbeddedViewerHost, composing: boolean): number {
  const explicit = host.viewportRows;
  const rows = typeof explicit === "function" ? explicit() : explicit;
  return Math.max(1, Math.floor(rows) - (composing ? COMPOSER_ROWS : 0));
}

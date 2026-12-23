/**
 * runner-extension-scope.test.ts — the tool scope must do no filesystem work on
 * the per-call path.
 *
 * beforeToolCall runs on every tool call and nestedCallGate.allows on every
 * tool a codemode script reaches; both used to walk every extension and climb
 * directories reading package.json. Canonical names are memoized per path and
 * the allowed set is computed at install, so the call gates only read memory.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

const reads = vi.hoisted(() => ({ paths: [] as string[] }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    readFileSync: (...args: Parameters<typeof actual.readFileSync>) => {
      reads.paths.push(String(args[0]));
      return actual.readFileSync(...args);
    },
  };
});

import {
  extensionCanonicalNames,
  installExtensionToolScope,
  type NestedCallGate,
} from "../src/runner/extension-scope.js";

function makeSession() {
  let active: string[] = [];
  const listeners: Array<(event: { type: string }) => void> = [];
  return {
    getActiveToolNames: () => active,
    getAllTools: () => [],
    getToolDefinition: () => undefined,
    setActiveToolsByName: (names: string[]) => {
      active = [...names];
    },
    subscribe: (listener: (event: { type: string }) => void) => {
      listeners.push(listener);
      return () => {};
    },
    listeners,
    agent: {},
  } as any;
}

describe("extension-scope hot path", () => {
  it("reads package.json at most once per extension path and computes scope once at install", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ext-scope-cache-"));
    try {
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({ name: "@scope/test-ext", pi: { extensions: ["./dist"] } }),
      );
      mkdirSync(join(dir, "dist"));
      writeFileSync(join(dir, "dist", "index.js"), "export default () => {};");
      const extPath = join(dir, "dist", "index.js");
      const manifest = join(dir, "package.json");

      expect(extensionCanonicalNames(extPath)).toEqual(["dist", "test-ext"]);
      expect(extensionCanonicalNames(extPath)).toEqual(["dist", "test-ext"]);
      expect(reads.paths.filter((path) => path === manifest)).toHaveLength(1);

      const session = makeSession();
      const gate: NestedCallGate = {};
      const extension = {
        path: extPath,
        tools: new Map([
          ["mcp__srv__keep", {}],
          ["mcp__srv__drop", {}],
          ["other_tool", {}],
        ]),
      };
      installExtensionToolScope(session, {
        loader: {
          getExtensions: () => ({ extensions: [extension] }),
        } as any,
        toolNames: ["read"],
        disallowedSet: undefined,
        extNames: new Set(),
        narrowing: new Map(),
        mcpToolPatterns: ["mcp__srv__k*"],
        readmitToolNames: new Set(),
        nestedCallGate: gate,
        handlerOnlyPaths: new Set(),
      });
      expect(reads.paths.filter((path) => path === manifest)).toHaveLength(1);

      reads.paths.length = 0;
      await expect(
        session.agent.beforeToolCall({ toolCall: { name: "mcp__srv__keep" } }),
      ).resolves.toBeUndefined();
      expect(reads.paths).toEqual([]);
      await expect(
        session.agent.beforeToolCall({ toolCall: { name: "mcp__srv__keep" } }),
      ).resolves.toBeUndefined();
      expect(reads.paths).toEqual([]);

      await expect(
        session.agent.beforeToolCall({ toolCall: { name: "mcp__srv__drop" } }),
      ).resolves.toMatchObject({ block: true });
      expect(gate.allows?.("mcp__srv__keep")).toBe(true);
      expect(gate.allows?.("mcp__srv__drop")).toBe(false);
      expect(reads.paths).toEqual([]);

      // The allowed set is fixed at install until the next turn_end renarrow.
      extension.tools.set("late_tool", {});
      expect(gate.allows?.("late_tool")).toBe(false);
      await expect(
        session.agent.beforeToolCall({ toolCall: { name: "late_tool" } }),
      ).resolves.toMatchObject({ block: true });
      for (const listener of session.listeners) listener({ type: "turn_end" });
      expect(gate.allows?.("late_tool")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

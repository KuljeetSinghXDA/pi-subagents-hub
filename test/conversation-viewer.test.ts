import { initTheme } from "@earendil-works/pi-coding-agent";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentRecord } from "../src/types.js";
import type { ViewerBackgroundAction } from "../src/ui/conversation-viewer.js";
import { invocationSummary } from "../src/ui/hub/hub-headers.js";

// The transcript components read pi's global theme; only the TUI normally sets it up.
initTheme(undefined, false);

// ── Mock wrapTextWithAnsi ──────────────────────────────────────────────
// We need to control what wrapTextWithAnsi returns to simulate the
// upstream bug (returning lines wider than requested width).
// vi.mock is hoisted and intercepts before conversation-viewer.ts binds
// its import.

let wrapOverride: ((text: string, width: number) => string[]) | null = null;
/** Bumped per `new Markdown(...)`, so a test can assert the per-message cache holds. */
let markdownConstructions = 0;
/** Bumped per Markdown render attempt, including failed ones. */
let markdownRenderCalls = 0;
/** Forces the Markdown component to throw, for the viewer's fallback path. */
let markdownThrows = false;

vi.mock("@earendil-works/pi-tui", async (importOriginal) => {
  const original = await importOriginal<typeof import("@earendil-works/pi-tui")>();
  return {
    ...original,
    Markdown: class extends original.Markdown {
      constructor(...args: ConstructorParameters<typeof original.Markdown>) {
        markdownConstructions++;
        super(...args);
      }
      render(width: number): string[] {
        markdownRenderCalls++;
        // Real trigger is ~54 nested blockquotes overflowing pi-tui's recursive
        // renderer. Forced rather than reproduced: a real overflow costs ~2.4s
        // and its depth depends on the platform's stack limit, so reproducing it
        // makes the test both slow and liable to stop triggering silently.
        if (markdownThrows) throw new RangeError("Maximum call stack size exceeded");
        return super.render(width);
      }
    },
    wrapTextWithAnsi: (...args: [string, number]) => {
      if (wrapOverride) return wrapOverride(...args);
      return original.wrapTextWithAnsi(...args);
    },
  };
});

// Must import AFTER vi.mock declaration (vitest hoists vi.mock but the
// dynamic import of the test subject must happen after)
const { visibleWidth } = await import("@earendil-works/pi-tui");
const { ConversationViewer } = await import("../src/ui/conversation-viewer.js");

// ── Helpers ────────────────────────────────────────────────────────────

function mockTui(rows = 40, columns = 80) {
  return {
    terminal: { rows, columns },
    requestRender: vi.fn(),
  } as any;
}

/** Embedded host with the viewport height the old windowed overlay left for content. */
function mockHost(rows = 40, over: Record<string, unknown> = {}) {
  return {
    viewportRows: Math.max(1, Math.floor((rows * 70) / 100) - 6),
    onBack: vi.fn(),
    ...over,
  };
}

function mockSession(messages: any[] = []) {
  let listener: ((event: any) => void) | undefined;
  return {
    messages,
    subscribe: vi.fn((l: any) => {
      listener = l;
      return () => {};
    }),
    /** Fire the session event a real pi session would fire for a transcript change. */
    emit: (event: any = { type: "message_update" }) => listener?.(event),
    dispose: vi.fn(),
    getSessionStats: () => ({ tokens: { input: 0, output: 0, cacheWrite: 0 } }),
  } as any;
}

function mockRecord(overrides: Partial<AgentRecord> = {}): AgentRecord {
  return {
    id: "test-1",
    type: "general-purpose",
    description: "test agent",
    status: "running",
    toolUses: 0,
    startedAt: Date.now(),
    ...overrides,
  } as AgentRecord;
}

function ansiTheme() {
  return {
    fg: (_color: string, text: string) => `\x1b[38;5;240m${text}\x1b[0m`,
    bold: (text: string) => `\x1b[1m${text}\x1b[22m`,
  } as any;
}

function assertAllLinesFit(lines: string[], width: number) {
  for (let i = 0; i < lines.length; i++) {
    const vw = visibleWidth(lines[i]);
    expect(vw, `line ${i} exceeds width (${vw} > ${width}): ${JSON.stringify(lines[i])}`).toBeLessThanOrEqual(width);
  }
}

// ── Tests ──────────────────────────────────────────────────────────────

beforeEach(() => {
  wrapOverride = null;
  markdownConstructions = 0;
  markdownRenderCalls = 0;
  markdownThrows = false;
});

describe("hub invocation summary", () => {
  /** The `↳` line's content for a record — the hub header block's second row. */
  function invocationLine(invocation: AgentRecord["invocation"]): string {
    return invocationSummary(mockRecord({ invocation }));
  }

  // The canonical id, not the short label the widget uses: this overlay is
  // opened to inspect one agent and has the width to disambiguate providers.
  it("names the model with its provider", () => {
    expect(invocationLine({
      modelName: "sonnet 4.6",
      modelId: "anthropic/claude-sonnet-4-6",
      thinking: "high",
      maxTurns: 60,
    })).toBe("anthropic/claude-sonnet-4-6 · thinking: high · max turns: 60");
  });

  it("falls back to the short label when no canonical id was captured", () => {
    expect(invocationLine({ modelName: "sonnet 4.6", thinking: "high" }))
      .toBe("sonnet 4.6 · thinking: high");
  });

  it("discloses a model and level the run did not honor", () => {
    expect(invocationLine({
      modelName: "haiku 4.5",
      modelId: "anthropic/claude-haiku-4-5",
      requestedModel: "google/gemini-3-pro",
      thinking: "low",
      requestedThinking: "max",
    })).toBe("anthropic/claude-haiku-4-5 (asked google/gemini-3-pro) · thinking: low (asked max)");
  });

  it("renders the empty row for a record with no invocation", () => {
    // The row is one of the header block's three: it stays, so the rule and
    // the body below it do not move by a row per record.
    expect(invocationLine(undefined)).toBe("—");
  });
});

describe("ConversationViewer", () => {
  it("returns to the host on Ctrl+C when not composing", () => {
    const back = vi.fn();
    const viewer = new ConversationViewer(
      mockTui(), mockSession(), mockRecord(), undefined, ansiTheme(), mockHost(40, { onBack: back }),
    );

    viewer.handleInput("\x03");

    expect(back).toHaveBeenCalledOnce();
  });

  describe("render width safety", () => {
    const widths = [40, 80, 120, 216];

    it("no line exceeds width with empty messages", () => {
      for (const w of widths) {
        const viewer = new ConversationViewer(
          mockTui(30, w), mockSession([]), mockRecord(), undefined, ansiTheme(), mockHost(30),
        );
        assertAllLinesFit(viewer.render(w), w);
      }
    });

    it("no line exceeds width with plain text messages", () => {
      const messages = [
        { role: "user", content: "Hello, how are you?" },
        { role: "assistant", content: [{ type: "text", text: "I am fine, thank you for asking." }] },
      ];
      for (const w of widths) {
        const viewer = new ConversationViewer(
          mockTui(30, w), mockSession(messages), mockRecord(), undefined, ansiTheme(), mockHost(30),
        );
        assertAllLinesFit(viewer.render(w), w);
      }
    });

    it("keeps bordered rows exact-width at a double-width truncation boundary", () => {
      const width = 40;
      for (let prefixLength = 0; prefixLength < width; prefixLength++) {
        const viewer = new ConversationViewer(
          mockTui(30, width),
          mockSession([]),
          mockRecord({ description: `${"a".repeat(prefixLength)}界more` }),
          undefined,
          ansiTheme(),
          mockHost(30),
        );

        for (const line of viewer.render(width)) {
          expect(
            visibleWidth(line),
            `prefix ${prefixLength} produced an under-width bordered row: ${JSON.stringify(line)}`,
          ).toBe(width);
        }
      }
    });

    it("no line exceeds width when text is longer than viewport", () => {
      const longLine = "A".repeat(500);
      const messages = [
        { role: "user", content: longLine },
        { role: "assistant", content: [{ type: "text", text: longLine }] },
        { role: "toolResult", toolUseId: "t1", content: [{ type: "text", text: longLine }] },
      ];
      for (const w of widths) {
        const viewer = new ConversationViewer(
          mockTui(30, w), mockSession(messages), mockRecord(), undefined, ansiTheme(), mockHost(30),
        );
        assertAllLinesFit(viewer.render(w), w);
      }
    });

    it("no line exceeds width with embedded ANSI escape codes in content", () => {
      const ansiText = `\x1b[1mBold heading\x1b[22m and \x1b[31mred text\x1b[0m ${"X".repeat(300)}`;
      const messages = [
        { role: "toolResult", toolUseId: "t1", content: [{ type: "text", text: ansiText }] },
      ];
      for (const w of widths) {
        const viewer = new ConversationViewer(
          mockTui(30, w), mockSession(messages), mockRecord(), undefined, ansiTheme(), mockHost(30),
        );
        assertAllLinesFit(viewer.render(w), w);
      }
    });

    it("no line exceeds width with long URLs", () => {
      const url = "https://example.com/" + "a/b/c/d/e/".repeat(30) + "?q=" + "x".repeat(100);
      const messages = [
        { role: "assistant", content: [{ type: "text", text: `Check this link: ${url}` }] },
      ];
      for (const w of widths) {
        const viewer = new ConversationViewer(
          mockTui(30, w), mockSession(messages), mockRecord(), undefined, ansiTheme(), mockHost(30),
        );
        assertAllLinesFit(viewer.render(w), w);
      }
    });

    it("no line exceeds width with wide table-like content", () => {
      const header = "| " + Array.from({ length: 20 }, (_, i) => `Column${i}`).join(" | ") + " |";
      const dataRow = "| " + Array.from({ length: 20 }, () => "value123").join(" | ") + " |";
      const table = [header, dataRow, dataRow, dataRow].join("\n");
      const messages = [
        { role: "toolResult", toolUseId: "t1", content: [{ type: "text", text: table }] },
      ];
      for (const w of widths) {
        const viewer = new ConversationViewer(
          mockTui(30, w), mockSession(messages), mockRecord(), undefined, ansiTheme(), mockHost(30),
        );
        assertAllLinesFit(viewer.render(w), w);
      }
    });

    it("no line exceeds width with bashExecution messages", () => {
      const messages = [
        {
          role: "bashExecution", command: "cat " + "/very/long/path/".repeat(20) + "file.txt",
          output: "O".repeat(600),
          exitCode: 0, cancelled: false, truncated: false, timestamp: Date.now(),
        },
      ];
      for (const w of widths) {
        const viewer = new ConversationViewer(
          mockTui(30, w), mockSession(messages), mockRecord(), undefined, ansiTheme(), mockHost(30),
        );
        assertAllLinesFit(viewer.render(w), w);
      }
    });

    it("no line exceeds width with running activity indicator", () => {
      const activity = {
        activeTools: new Map([
          ["read", { toolName: "read", args: { path: "file.ts" } }],
          ["grep", { toolName: "grep", args: { pattern: "pattern" } }],
        ]),
        toolUses: 5, tokens: "10k", responseText: "R".repeat(400),
        session: { getSessionStats: () => ({ tokens: { total: 50000 } }) },
      };
      const messages = [
        { role: "user", content: "do the thing" },
        { role: "assistant", content: [{ type: "text", text: "working on it" }] },
      ];
      for (const w of widths) {
        const viewer = new ConversationViewer(
          mockTui(30, w), mockSession(messages), mockRecord({ status: "running" }), activity as any, ansiTheme(), mockHost(30),
        );
        assertAllLinesFit(viewer.render(w), w);
      }
    });

    it("no line exceeds width with tool calls", () => {
      const messages = [
        {
          role: "assistant",
          content: [
            { type: "text", text: "Let me check that." },
            { type: "toolCall", toolUseId: "t1", name: "very_long_tool_name_" + "x".repeat(200), input: {} },
          ],
        },
      ];
      for (const w of widths) {
        const viewer = new ConversationViewer(
          mockTui(30, w), mockSession(messages), mockRecord(), undefined, ansiTheme(), mockHost(30),
        );
        assertAllLinesFit(viewer.render(w), w);
      }
    });

    it("no line exceeds width at narrow terminal", () => {
      const messages = [
        { role: "user", content: "Hello world, this is a normal sentence." },
        { role: "assistant", content: [{ type: "text", text: "Sure, here's the answer." }] },
      ];
      for (const w of [8, 10, 15, 20]) {
        const viewer = new ConversationViewer(
          mockTui(30, w), mockSession(messages), mockRecord(), undefined, ansiTheme(), mockHost(30),
        );
        assertAllLinesFit(viewer.render(w), w);
      }
    });

    it("no line exceeds width with mixed ANSI + unicode content", () => {
      const text = `\x1b[32m✓\x1b[0m Test passed — 日本語テスト ${"あ".repeat(50)} \x1b[33m⚠\x1b[0m`;
      const messages = [
        { role: "toolResult", toolUseId: "t1", content: [{ type: "text", text }] },
      ];
      for (const w of widths) {
        const viewer = new ConversationViewer(
          mockTui(30, w), mockSession(messages), mockRecord(), undefined, ansiTheme(), mockHost(30),
        );
        assertAllLinesFit(viewer.render(w), w);
      }
    });
  });

  describe("Markdown rendering", () => {
    /** ANSI stripped, so an assertion is about the text and not the styling. */
    const strip = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");

    function viewerFor(
      messages: any[],
      /** Tall enough that the assertion reads the whole transcript, not the scrolled window. */
      rows = 200,
    ) {
      const session = mockSession(messages);
      const viewer = new ConversationViewer(
        mockTui(rows, 80), session, mockRecord({ status: "completed" }), undefined,
        ansiTheme(), mockHost(rows),
      );
      // Tests that mutate `messages` in place fire the session event pi
      // always fires for a transcript change — the content-lines cache keys
      // off those events.
      (viewer as any).emitSession = session.emit;
      return viewer;
    }

    const assistant = (text: string) => [{ role: "assistant", content: [{ type: "text", text }] }];
    const result = (text: string) => [{ role: "toolResult", toolUseId: "t1", content: [{ type: "text", text }] }];

    /** A session that streams: `state.streamingMessage` plus a captured event listener. */
    function streamingSession(messages: any[], streamingMessage: any) {
      let listener: ((event: any) => void) | undefined;
      const session = {
        messages,
        state: { streamingMessage },
        subscribe: vi.fn((l: any) => {
          listener = l;
          return () => {};
        }),
        dispose: vi.fn(),
        getSessionStats: () => ({ tokens: { input: 0, output: 0, cacheWrite: 0 } }),
      } as any;
      return { session, emit: (event: any) => listener?.(event) };
    }

    it("renders the in-flight streaming message after the completed ones", () => {
      const { session } = streamingSession(assistant("final part"), {
        role: "assistant",
        content: [{ type: "text", text: "streaming part" }],
      });
      const viewer = new ConversationViewer(
        mockTui(200, 80), session, mockRecord({ status: "running" }), undefined,
        ansiTheme(), mockHost(200),
      );
      const content = ((viewer as any).buildContentLines(76) as string[]).map(strip);

      expect(content.join("\n")).toContain("final part");
      expect(content.join("\n")).toContain("streaming part");
    });

    it("shows a working indicator while the streaming message has nothing legible yet", () => {
      const { session } = streamingSession(assistant("earlier done"), { role: "assistant", content: [] });
      const viewer = new ConversationViewer(
        mockTui(200, 80), session, mockRecord({ status: "running" }), undefined,
        ansiTheme(), mockHost(200),
      );
      const content = ((viewer as any).buildContentLines(76) as string[]).map(strip);

      expect(content.join("\n")).toContain("✻ thinking…");
    });

    

    it("renders assistant Markdown by default instead of raw source markers", () => {
      const out = strip(viewerFor(assistant("# Heading\n\n- first\n- second\n\n**bold**")).render(80).join("\n"));

      expect(out).toContain("Heading");
      expect(out).not.toContain("# Heading");
      expect(out).not.toContain("**bold**");
      expect(out).toContain("bold");
    });

    

    

    

    

    

    

    it("keeps tool results dim even when rendering them as Markdown", () => {
      // Reads the content line directly: every bordered row carries the theme's
      // escape on its `│`, so asserting on rendered output would pass either way.
      const viewer = viewerFor(result("plain result text"));
      const line = (viewer as any).buildContentLines(76)
        .find((l: string) => strip(l).includes("plain result text"));

      expect(line).toContain("\x1b[38;5;240m");
    });

    it("keeps tool results dim on the literal path too", () => {
      const viewer = viewerFor(result("plain result text"));
      const line = (viewer as any).buildContentLines(76)
        .find((l: string) => strip(l).includes("plain result text"));

      expect(line).toContain("\x1b[38;5;240m");
    });

    it("reuses one Markdown per message across renders", () => {
      const viewer = viewerFor(assistant("# Heading"));
      viewer.render(80);
      const afterFirst = markdownConstructions;
      viewer.render(80);
      viewer.render(80);

      expect(afterFirst).toBe(1);
      expect(markdownConstructions).toBe(afterFirst);
    });

    it("reuses the built content lines between session events, rebuilds on one", () => {
      // D8 regression guard: the transcript walk (Markdown re-parse, ANSI
      // truncation of every line) is O(messages); rendering twice per frame
      // without an event must not redo it. A session event (the only way the
      // transcript changes) must invalidate.
      const messages = assistant("# heading");
      const viewer = viewerFor(messages, "all");
      viewer.render(80);
      const afterFirst = markdownRenderCalls;

      viewer.render(80);
      viewer.render(80);
      expect(markdownRenderCalls).toBe(afterFirst); // no event → cached

      (viewer as any).emitSession();
      viewer.render(80);
      expect(markdownRenderCalls).toBe(afterFirst + 1); // event → rebuilt
    });

    it("re-renders a message whose text is still streaming", () => {
      const messages = assistant("# One");
      const viewer = viewerFor(messages);
      expect(strip(viewer.render(80).join("\n"))).toContain("One");

      messages[0].content[0].text = "# Two";
      (viewer as any).emitSession();
      const out = strip(viewer.render(80).join("\n"));

      expect(out).toContain("Two");
      expect(out).not.toContain("One");
      // In Pi 1.5.0+, AssistantMessageComponent reuses its Markdown slot via setText()
      expect(markdownConstructions).toBe(1);
    });

    it("renders Markdown to fit, so the overwidth clamp never has to cut it", () => {
      const text = `# ${"Heading ".repeat(20)}\n\n| a | b |\n|---|---|\n| ${"x".repeat(90)} | 2 |\n\n\`\`\`js\nconst x = ${"1".repeat(120)};\n\`\`\``;
      // From 20 up: below that the `[Assistant]` role label is itself wider than
      // the viewport, so the clamp legitimately fires on chrome rather than content.
      // Narrower widths stay covered by the wrapTextWithAnsi safety net above.
      for (const w of [20, 40, 80, 120]) {
        const viewer = new ConversationViewer(
          mockTui(30, w), mockSession(assistant(text)), mockRecord(), undefined, ansiTheme(), mockHost(30),
        );
        const content = (viewer as any).buildContentLines(w) as string[];

        assertAllLinesFit(content, w);
        // `truncateToWidth` is the #7 backstop, not what keeps these in bounds —
        // if it fires on Markdown output, content is being silently cut.
        expect(content.filter(l => strip(l).endsWith("..."))).toEqual([]);
      }
    });
  });

  describe("safety net against upstream wrapTextWithAnsi bugs", () => {
    // These tests call buildContentLines() directly (via the private method)
    // because render() has its own truncation via row(). The safety net in
    // buildContentLines is what prevents the TUI crash — it must clamp
    // independently of render().

    /** Call the private buildContentLines method directly. */
    function callBuildContentLines(viewer: InstanceType<typeof ConversationViewer>, width: number): string[] {
      return (viewer as any).buildContentLines(width);
    }

    it("mock is intercepting wrapTextWithAnsi", async () => {
      const { wrapTextWithAnsi } = await import("@earendil-works/pi-tui");
      wrapOverride = () => ["MOCK_SENTINEL"];
      expect(wrapTextWithAnsi("anything", 10)).toEqual(["MOCK_SENTINEL"]);
      wrapOverride = null;
    });

    it("clamps overwidth lines from toolResult content", () => {
      const w = 80;
      wrapOverride = () => ["X".repeat(w + 50)];

      const messages = [
        { role: "toolResult", toolUseId: "t1", content: [{ type: "text", text: "output" }] },
      ];
      const viewer = new ConversationViewer(
        mockTui(30, w), mockSession(messages), mockRecord(), undefined, ansiTheme(), mockHost(30),
      );
      assertAllLinesFit(callBuildContentLines(viewer, w), w);
    });

    it("clamps overwidth lines from user message content", () => {
      const w = 80;
      wrapOverride = () => ["Y".repeat(w + 100)];

      const messages = [{ role: "user", content: "hello" }];
      const viewer = new ConversationViewer(
        mockTui(30, w), mockSession(messages), mockRecord(), undefined, ansiTheme(), mockHost(30),
      );
      assertAllLinesFit(callBuildContentLines(viewer, w), w);
    });

    it("clamps overwidth lines from assistant message content", () => {
      const w = 80;
      wrapOverride = () => ["Z".repeat(w + 100)];

      const messages = [
        { role: "assistant", content: [{ type: "text", text: "response" }] },
      ];
      const viewer = new ConversationViewer(
        mockTui(30, w), mockSession(messages), mockRecord(), undefined, ansiTheme(), mockHost(30),
      );
      assertAllLinesFit(callBuildContentLines(viewer, w), w);
    });

    it("clamps overwidth lines from bashExecution output", () => {
      const w = 80;
      wrapOverride = () => ["B".repeat(w + 100)];

      const messages = [
        {
          role: "bashExecution", command: "ls", output: "out",
          exitCode: 0, cancelled: false, truncated: false, timestamp: Date.now(),
        },
      ];
      const viewer = new ConversationViewer(
        mockTui(30, w), mockSession(messages), mockRecord(), undefined, ansiTheme(), mockHost(30),
      );
      assertAllLinesFit(callBuildContentLines(viewer, w), w);
    });

    it("clamps overwidth lines that also contain ANSI codes", () => {
      const w = 80;
      wrapOverride = () => [`\x1b[1m\x1b[31m${"W".repeat(w + 30)}\x1b[0m`];

      const messages = [
        { role: "toolResult", toolUseId: "t1", content: [{ type: "text", text: "output" }] },
      ];
      const viewer = new ConversationViewer(
        mockTui(30, w), mockSession(messages), mockRecord(), undefined, ansiTheme(), mockHost(30),
      );
      assertAllLinesFit(callBuildContentLines(viewer, w), w);
    });
  });

  describe("background key", () => {
    const W = 80;

    const backgroundViewer = (record: AgentRecord, action?: ViewerBackgroundAction) =>
      new ConversationViewer(
        mockTui(30, W), mockSession([]), record, undefined, ansiTheme(), mockHost(30),
        undefined, undefined, action,
      );

    /** An action available until it is sent, as the extension's is. */
    const oneShotAction = () => {
      let available = true;
      const send = vi.fn(() => { available = false; });
      return { available: () => available, send };
    };

    it("sends once while the owner says the run can be handed off", () => {
      const action = oneShotAction();
      const viewer = backgroundViewer(mockRecord({ status: "running" }), action);
      viewer.handleInput("b");
      expect(action.send).toHaveBeenCalledTimes(1);
      viewer.handleInput("b");
      expect(action.send).toHaveBeenCalledTimes(1);
    });

    it("ignores b when the owner says it is unavailable", () => {
      // The record alone cannot say: a blocking, running agent-generator spawn
      // has no tool call to release. Only the owner's answer counts.
      const send = vi.fn();
      const viewer = backgroundViewer(
        mockRecord({ status: "running", blocking: true }), { available: () => false, send },
      );
      viewer.handleInput("b");
      expect(send).not.toHaveBeenCalled();
    });

    it("ignores b entirely when no action is supplied", () => {
      const viewer = backgroundViewer(mockRecord({ status: "running", blocking: true }), undefined);
      expect(() => viewer.handleInput("b")).not.toThrow();
    });
  });

  describe("steer composer", () => {
    const W = 80;

    function makeViewer(opts: { status?: AgentRecord["status"]; onSteer?: (m: string) => Promise<boolean> } = {}) {
      const onSteer = opts.onSteer ?? vi.fn().mockResolvedValue(true);
      const tui = mockTui(30, W);
      const viewer = new ConversationViewer(
        tui, mockSession(), mockRecord({ status: opts.status ?? "running" }),
        undefined, ansiTheme(), mockHost(30), undefined, onSteer,
      );
      return { viewer, tui, onSteer };
    }

    it("opens the composer on Enter for a running agent", () => {
      const { viewer } = makeViewer();
      expect(viewer.composing).toBe(false);

      viewer.handleInput("\r"); // Enter
      const out = viewer.render(W).join("\n");
      expect(viewer.composing).toBe(true);
      expect(out).toContain("Enter send · Esc cancel");
    });

    it("typing then Enter sends the trimmed message and closes the composer", async () => {
      const { viewer, onSteer } = makeViewer();
      viewer.handleInput("\r"); // open composer
      for (const ch of "  hello  ") viewer.handleInput(ch);
      viewer.handleInput("\r"); // send

      expect(onSteer).toHaveBeenCalledWith("hello");
      await vi.waitFor(() => expect(viewer.composing).toBe(false));
      expect(viewer.render(W).join("\n")).not.toContain("Enter send"); // composer closed
    });

    it("keeps the draft until steering acceptance and blocks duplicate sends", async () => {
      let accept!: (value: boolean) => void;
      const onSteer = vi.fn(() => new Promise<boolean>(resolve => { accept = resolve; }));
      const { viewer } = makeViewer({ onSteer });
      viewer.handleInput("\r");
      viewer.handleInput("keep this draft");
      viewer.handleInput("\r");

      expect(viewer.composing).toBe(true);
      expect(viewer.render(W).join("\n")).toContain("Sending");
      expect(viewer.render(W).join("\n")).toContain("keep this draft");
      viewer.handleInput("\r");
      expect(onSteer).toHaveBeenCalledExactlyOnceWith("keep this draft");
      accept(true);
      await vi.waitFor(() => expect(viewer.composing).toBe(false));
    });

    it("keeps a rejected draft with a visible error and allows retry", async () => {
      let reject!: (error: Error) => void;
      const onSteer = vi.fn()
        .mockImplementationOnce(() => new Promise<boolean>((_resolve, fail) => { reject = fail; }))
        .mockResolvedValue(true);
      const { viewer } = makeViewer({ onSteer });
      viewer.handleInput("\r");
      viewer.handleInput("  keep this draft  ");
      viewer.handleInput("\r");
      reject(new Error("session closed"));

      await vi.waitFor(() => expect(viewer.render(W).join("\n")).toContain("Failed to send: session closed"));
      expect(viewer.composing).toBe(true);
      expect(viewer.render(W).join("\n")).toContain("  keep this draft  ");
      viewer.handleInput("\r");
      await vi.waitFor(() => expect(viewer.composing).toBe(false));
      expect(onSteer).toHaveBeenNthCalledWith(2, "keep this draft");
    });

    it("keeps a refused send visible instead of losing the draft", async () => {
      const { viewer } = makeViewer({ onSteer: vi.fn().mockResolvedValue(false) });
      viewer.handleInput("\r");
      viewer.handleInput("too late");
      viewer.handleInput("\r");

      await vi.waitFor(() => expect(viewer.render(W).join("\n")).toContain("Failed to send: Agent is not running"));
      expect(viewer.composing).toBe(true);
      expect(viewer.render(W).join("\n")).toContain("too late");
    });

    it("Esc closes the composer while a steer is pending, without cancelling it", async () => {
      let accept!: (value: boolean) => void;
      const onSteer = vi.fn(() => new Promise<boolean>(resolve => { accept = resolve; }));
      const { viewer } = makeViewer({ onSteer });
      viewer.handleInput("\r");
      viewer.handleInput("keep waiting");
      viewer.handleInput("\r");

      const sending = viewer.render(W).join("\n");
      expect(sending).toContain("Sending");
      expect(sending).toContain("Esc cancel");

      viewer.handleInput("\x1b"); // Esc
      expect(viewer.composing).toBe(false);
      expect(onSteer).toHaveBeenCalledExactlyOnceWith("keep waiting");
      // The steer is still in flight: no second composer may start yet.
      viewer.handleInput("\r");
      expect(viewer.composing).toBe(false);

      accept(true);
      await vi.waitFor(() => expect((viewer as any).sending).toBe(false));
      viewer.handleInput("\r");
      expect(viewer.composing).toBe(true);
    });

    it("does not render or clear the composer when a resolved steer lands after disposal", async () => {
      let accept!: (value: boolean) => void;
      const onSteer = vi.fn(() => new Promise<boolean>(resolve => { accept = resolve; }));
      const { viewer, tui } = makeViewer({ onSteer });
      viewer.handleInput("\r");
      viewer.handleInput("late");
      viewer.handleInput("\r");
      await vi.waitFor(() => expect(onSteer).toHaveBeenCalled());
      const composer = (viewer as any).composer;
      viewer.dispose();
      tui.requestRender.mockClear();

      accept(true);
      await vi.waitFor(() => expect((viewer as any).sending).toBe(false));
      expect((viewer as any).composer).toBe(composer);
      expect(tui.requestRender).not.toHaveBeenCalled();
    });

    it("does not render or record a rejected steer after disposal", async () => {
      let reject!: (error: Error) => void;
      const onSteer = vi.fn(() => new Promise<boolean>((_resolve, fail) => { reject = fail; }));
      const { viewer, tui } = makeViewer({ onSteer });
      viewer.handleInput("\r");
      viewer.handleInput("late");
      viewer.handleInput("\r");
      await vi.waitFor(() => expect(onSteer).toHaveBeenCalled());
      viewer.dispose();
      tui.requestRender.mockClear();

      reject(new Error("late failure"));
      await vi.waitFor(() => expect((viewer as any).sending).toBe(false));
      expect((viewer as any).steerError).toBeUndefined();
      expect(tui.requestRender).not.toHaveBeenCalled();
    });

    it("Esc cancels the composer without sending", () => {
      const { viewer, onSteer } = makeViewer();
      viewer.handleInput("\r"); // open composer
      for (const ch of "draft") viewer.handleInput(ch);
      viewer.handleInput("\x1b"); // Esc

      expect(onSteer).not.toHaveBeenCalled();
      expect(viewer.render(W).join("\n")).not.toContain("Enter send");
    });

    it("an empty submit just returns (like Esc), without calling onSteer", () => {
      const { viewer, onSteer } = makeViewer();
      viewer.handleInput("\r"); // open composer
      viewer.handleInput("\r"); // empty submit
      expect(onSteer).not.toHaveBeenCalled();
      expect(viewer.render(W).join("\n")).not.toContain("Enter send"); // composer closed
    });

    it("scroll keys are inert while composing (input owns them)", () => {
      const { viewer } = makeViewer();
      viewer.handleInput("\r"); // open composer
      // 'j' would normally scroll, but here it types into the composer.
      viewer.handleInput("j");
      expect(viewer.render(W).join("\n")).toContain("Enter send · Esc cancel");
    });

    it("does not open the composer once the agent is no longer running", () => {
      const { viewer, onSteer } = makeViewer({ status: "completed" });
      viewer.handleInput("\r");
      expect(viewer.composing).toBe(false);
      expect(viewer.render(W).join("\n")).not.toContain("Enter send");
      expect(onSteer).not.toHaveBeenCalled();
    });

    it("does not open the composer when no onSteer handler is provided", () => {
      const viewer = new ConversationViewer(
        mockTui(30, W), mockSession(), mockRecord({ status: "running" }), undefined, ansiTheme(), mockHost(30),
      );
      expect(() => viewer.handleInput("\r")).not.toThrow();
      expect(viewer.composing).toBe(false);
      expect(viewer.render(W).join("\n")).not.toContain("Enter send");
    });

    it("composer rows never exceed width", () => {
      for (const w of [40, 80, 120]) {
        const tui = mockTui(30, w);
        const viewer = new ConversationViewer(
          tui, mockSession(), mockRecord({ status: "running" }),
          undefined, ansiTheme(), mockHost(30), undefined, vi.fn(),
        );
        viewer.handleInput("\r"); // open composer
        for (const ch of "x".repeat(200)) viewer.handleInput(ch);
        assertAllLinesFit(viewer.render(w), w);
      }
    });
  });
});

describe("ConversationViewer embedded host contract", () => {
  const plainTheme = { fg: (_c: string, t: string) => t, bold: (t: string) => t } as any;

  function embedded(hostOver: Record<string, unknown>, messages: any[] = [], over: Partial<AgentRecord> = {}, activity?: any) {
    return new ConversationViewer(
      mockTui(24, 60),
      mockSession(messages),
      mockRecord(over),
      activity,
      plainTheme,
      { viewportRows: 10, onBack: vi.fn(), ...hostOver },
    );
  }

  it("renders exactly `viewportRows` content rows and no chrome of its own", () => {
    const viewer = embedded(
      { viewportRows: 4 },
      [{ role: "user", content: "hello" }],
    );
    const lines = viewer.render(60);
    expect(lines).toHaveLength(4);
    const out = lines.join("\n");
    // No header block, no rule, no footer row — the host's frame owns them.
    expect(out).not.toContain("↳");
    expect(out).not.toContain("─");
    expect(out).not.toContain("m md");
    expect(out).not.toContain("Esc close");
    const stripped = lines.map(l => l.replace(/\x1b\[[0-9;]*m/g, "").trim());
    expect(stripped).toContain("[User]");
    expect(stripped).toContain("hello");
  });

  it("re-reads viewportRows each render, so the host can resize the pane", () => {
    let rows = 7;
    const viewer = embedded({ viewportRows: () => rows }, [{ role: "user", content: "hello" }]);
    expect(viewer.render(60)).toHaveLength(7);
    rows = 4;
    expect(viewer.render(60)).toHaveLength(4);
  });

  it("keeps the composer inside the host's viewport budget", () => {
    const tui = mockTui(24, 60);
    const viewer = new ConversationViewer(
      tui, mockSession([{ role: "user", content: "hi" }]), mockRecord(), undefined, plainTheme,
      { viewportRows: 6, onBack: vi.fn() }, undefined, vi.fn(),
    );
    viewer.handleInput("\r"); // Enter opens the composer
    const lines = viewer.render(60);
    const out = lines.join("\n");
    // The composer's two rows come out of the host's budget, so the viewer's
    // total never exceeds viewportRows.
    expect(lines).toHaveLength(6);
    expect(out).toContain("Enter send");
    expect(out).toContain("Esc cancel");
    expect(out).not.toContain("m md");
  });

  it("puts the live activity tail directly under the last content row", () => {
    const activity = { activeTools: new Map([["t1", { toolName: "bash", args: { command: "npm test" } }]]), responseText: "", turnCount: 1 };
    const viewer = embedded({ viewportRows: 8 }, [{ role: "user", content: "hi" }], {}, activity);
    const lines = viewer.render(60);
    const tail = lines.findIndex(l => l.includes("▍"));
    expect(tail).toBeGreaterThan(0);
    // The user bubble pads itself with a background row above and below its
    // text, so the row above the tail may be that pad — but only that pad.
    const bare = (l: string) => l.replace(/\x1b\[[0-9;]*m/g, "").trim();
    const nearestContent = bare(lines[tail - 1]) !== "" ? lines[tail - 1] : lines[tail - 2];
    expect(bare(nearestContent)).toBe("hi");
  });
});

/**
 * The window frame the agent hub draws through.
 *
 * One surface — `╭───╮` edges, padded `│ content │` rows, a two-pane split
 * whose three bars partition the width exactly, a footer that drops its least
 * useful hints rather than cutting one in half, and a body height derived from
 * the overlay's share of the terminal. `window-frame.ts` is that geometry
 * once; these tests pin the primitives and pin that the hub actually renders
 * through them, so a hand-rolled copy cannot grow back unnoticed.
 */
import { readdirSync, readFileSync } from "node:fs";
import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import {
  clampMasterListWidth,
  type FooterHint,
  FRAME_BARS,
  footerBand,
  frameEdge,
  MASTER_LIST_WIDTH,
  masterPaneGeometry,
  PI_PANE_BOX,
  paneBodyHeight,
  renderWindow,
  splitEdge,
  UNICODE_PANE_BOX,
  WINDOW_CHROME_ROWS,
} from "../src/ui/window-frame.js";


describe("master pane geometry", () => {
  it("pins the hub's master at 18 content columns at every two-pane width", () => {
    expect(MASTER_LIST_WIDTH).toBe(18);
    for (const width of [60, 100, 120]) {
      expect(masterPaneGeometry(width).listWidth, `w=${width}`).toBe(MASTER_LIST_WIDTH);
    }
  });

  it("gives the master cell way rather than tearing a narrow window", () => {
    const panes = masterPaneGeometry(12);
    expect(panes.listWidth).toBeLessThan(MASTER_LIST_WIDTH);
    expect(1 + panes.leftCellWidth + 1 + panes.rightCellWidth + 1).toBe(12);
  });

  it("partitions the width between the three bars and both cells", () => {
    for (const width of [12, 24, 60, 100, 137]) {
      for (const pad of [0, 1]) {
        const panes = masterPaneGeometry(width, MASTER_LIST_WIDTH, pad);
        expect(panes.listWidth + panes.detailWidth + FRAME_BARS + 4 * pad, `w=${width} pad=${pad}`).toBe(width);
      }
    }
  });
});

describe("window chrome", () => {
  it("draws edges corner to corner", () => {
    expect(frameEdge(12, UNICODE_PANE_BOX, "top")).toBe(`╭${"─".repeat(10)}╮`);
    expect(frameEdge(12, UNICODE_PANE_BOX, "bottom")).toBe(`╰${"─".repeat(10)}╯`);
    expect(frameEdge(1, UNICODE_PANE_BOX, "top")).toBe("╭╮");
  });

  it("puts a tee where the two panes meet, title included", () => {
    const top = splitEdge(24, 8, UNICODE_PANE_BOX, "top", " Agents ");
    expect(top).toBe(`╭ Agents ┬${"─".repeat(13)}╮`);
    expect(top.length).toBe(24);
    const bottom = splitEdge(24, 8, UNICODE_PANE_BOX, "bottom");
    expect(bottom).toBe(`╰${"─".repeat(8)}┴${"─".repeat(13)}╯`);
    expect(bottom.length).toBe(24);
  });

  it("names a single-pane window on its top edge, where it has no tee to hang a title on", () => {
    const titled = frameEdge(40, UNICODE_PANE_BOX, "top", " Agents & Workflows ");
    expect(titled).toBe(`╭ Agents & Workflows ${"─".repeat(18)}╮`);
    expect(visibleWidth(titled)).toBe(40);
    // An untitled edge is unchanged: the title is optional, not a second shape.
    expect(frameEdge(12, UNICODE_PANE_BOX, "top", "")).toBe(frameEdge(12, UNICODE_PANE_BOX, "top"));
  });
});

describe("the header rule row", () => {
  const text = (line: WorkflowCardLine) => line.map(segment => segment.text).join("");

  it("fills the detail cell, the cell's pad columns as inset, the master cell carrying on", () => {
    const panes = masterPaneGeometry(120);
    const lines = renderWindow({
      width: 120,
      box: UNICODE_PANE_BOX,
      panes,
      title: " Agents & Workflows ",
      rows: [
        { kind: "split", left: [{ text: "SUBAGENTS" }], right: [{ text: "● explore" }] },
        { kind: "split", left: [{ text: "❯ ● explore" }], right: [{ text: "  ↳ model" }] },
        { kind: "headerRule", left: [{ text: "  ○ audit" }] },
        { kind: "split", left: [], right: [{ text: "body" }] },
      ],
    });
    // `│` + the whole master cell + `│` + the detail cell + `│`.
    expect(text(lines[3])).toBe(`│ ${"  ○ audit".padEnd(18)} │ ${"─".repeat(95)} │`);
    expect(visibleWidth(text(lines[3]))).toBe(120);
  });

  it("spans a single-pane window's row, the window's own inset either side", () => {
    const lines = renderWindow({
      width: 40,
      box: UNICODE_PANE_BOX,
      title: " Agents & Workflows ",
      rows: [{ kind: "headerRule" }],
    });
    expect(text(lines[0])).toBe(`╭ Agents & Workflows ${"─".repeat(18)}╮`);
    expect(text(lines[1])).toBe(`│ ${"─".repeat(36)} │`);
    expect(visibleWidth(text(lines[1]))).toBe(40);
  });
});

describe("the band rule row", () => {
  const text = (line: WorkflowCardLine) => line.map(segment => segment.text).join("");

  it("carries the `┴` the divider ends at, with a plain bottom edge below", () => {
    const panes = masterPaneGeometry(120);
    const lines = renderWindow({
      width: 120,
      box: UNICODE_PANE_BOX,
      panes,
      title: " Agents & Workflows ",
      rows: [
        { kind: "split", left: [{ text: "❯ ● explore" }], right: [{ text: "body" }] },
        { kind: "band" },
        { kind: "full", cells: [{ text: "⏎ transcript" }] },
      ],
    });
    expect(text(lines[0]!)).toBe(`╭ Agents & Workflows ┬${"─".repeat(97)}╮`);
    expect(text(lines[1]!)).toBe(`│${" ❯ ● explore".padEnd(20)}│${" body".padEnd(97)}│`);
    // The whole inner width, the `┴` in the divider's column — index 21 at 120.
    expect(text(lines[2]!)).toBe(`│ ${"─".repeat(19)}┴${"─".repeat(96)} │`);
    expect(text(lines[2]!).indexOf("┴")).toBe(21);
    expect(text(lines[3]!)).toBe(`│ ${"⏎ transcript".padEnd(116)} │`);
    // Plain: the divider terminates at the band, so no tee dangles under it.
    expect(text(lines[4]!)).toBe(`╰${"─".repeat(118)}╯`);
    for (const line of lines) expect(visibleWidth(text(line))).toBe(120);
  });

  it("spans a single-pane window, where there is no divider to meet", () => {
    const lines = renderWindow({
      width: 40,
      box: UNICODE_PANE_BOX,
      rows: [{ kind: "band" }, { kind: "full", cells: [{ text: "left" }] }],
    });
    expect(text(lines[1]!)).toBe(`│ ${"─".repeat(36)} │`);
    expect(text(lines.at(-1)!)).toBe(`╰${"─".repeat(38)}╯`);
  });
});

describe("rule glyph access", () => {
  it("keeps the rule's bars in this module alone", () => {
    // A surface that grew a second rule would have to reach for the box's tee
    // fields to pick its bars; the byte-pinned rule lines in the dialog suites
    // catch a copy that hardcodes the glyphs instead.
    const dir = new URL("../src/ui/", import.meta.url);
    const files = readdirSync(dir).filter(name => name.endsWith(".ts") && name !== "window-frame.ts");
    expect(files.length).toBeGreaterThan(5);
    // Reading a bar off a box, or defining one: what a second rule needs.
    const ownRule = /(\bbox\.(?:leftTee|topTee|rightTee|bottomTee)|\b(?:leftTee|topTee|rightTee|bottomTee):)/;
    for (const file of files) {
      expect(readFileSync(new URL(file, dir), "utf-8"), `${file} draws its own rule`).not.toMatch(ownRule);
    }
  });
});

describe("body height basis", () => {
  it("subtracts the window's own chrome from the overlay's share", () => {
    expect(paneBodyHeight({ terminalRows: 40, viewportPct: 70, chromeRows: WINDOW_CHROME_ROWS, min: 6 }))
      .toBe(Math.floor((40 * 70) / 100) - WINDOW_CHROME_ROWS);
    expect(paneBodyHeight({ terminalRows: 40, viewportPct: 100, chromeRows: WINDOW_CHROME_ROWS, min: 6 }))
      .toBe(33);
  });

  it("floors at the minimum", () => {
    expect(paneBodyHeight({ terminalRows: 8, viewportPct: 70, chromeRows: WINDOW_CHROME_ROWS, min: 6 })).toBe(6);
  });
});

describe("the footer band", () => {
  const readout = (text: string): FooterHint => ({ text, group: "readout" });
  const action = (text: string): FooterHint => ({ text, group: "action" });
  const hint = (text: string, pinned = false): FooterHint => ({ text, group: "hint", pinned });
  const left = [readout("9 lines · 100%"), action("Enter steer"), action("x stop"), action("m md")];
  const right = [hint("PgUp/PgDn"), hint("j scroll"), hint("f full"), hint("Esc roster", true)];
  const band = (width: number) => footerBand({ width, left, right });
  const LEFT_FULL = "9 lines · 100% · Enter steer · x stop · m md";
  const RIGHT_FULL = "PgUp/PgDn · j scroll · f full · Esc roster";

  it("puts the left slot at the start and the right slot flush to the last column", () => {
    expect(band(200)).toBe(`${LEFT_FULL}${" ".repeat(200 - LEFT_FULL.length - RIGHT_FULL.length)}${RIGHT_FULL}`);
    expect(visibleWidth(band(200))).toBe(200);
    // A pair that only just fits keeps the spec's two columns between slots
    // (the readout included: 44 + 2 + 42).
    expect(band(88)).toBe(`${LEFT_FULL}  ${RIGHT_FULL}`);
    expect(visibleWidth(band(88))).toBe(88);
  });

  it("drops whole hints: the readout, then the left actions, then the right hints", () => {
    expect(band(89)).toBe(`9 lines · 100% · Enter steer · x stop · m md   ${RIGHT_FULL}`);
    expect(band(73)).toBe(`Enter steer · x stop · m md    ${RIGHT_FULL}`);
    expect(band(72)).toBe(`Enter steer · x stop · m md   ${RIGHT_FULL}`);
    expect(band(65)).toBe(`Enter steer · x stop   ${RIGHT_FULL}`);
    expect(band(54)).toBe(`${" ".repeat(12)}${RIGHT_FULL}`);
    // The right slot next, right-to-left, skipping the pinned escape anchor.
    expect(band(43)).toBe(` PgUp/PgDn · j scroll · f full · Esc roster`);
    expect(band(34)).toBe(` PgUp/PgDn · j scroll · Esc roster`);
    expect(band(21)).toBe(`${" ".repeat(11)}Esc roster`);
    expect(band(10)).toBe("Esc roster");
  });

  it("never cuts a hint in half, down to the last width that fits one", () => {
    const hints = ["9 lines", "100%", "Enter steer", "x stop", "m md", "PgUp/PgDn", "j scroll", "f full", "Esc roster"];
    for (let width = 10; width <= 200; width++) {
      const line = band(width);
      // A cut hint leaves its opening characters behind without the whole text
      // — the fitter must have dropped it instead, separator and all.
      for (const hintText of hints) {
        const fragment = hintText.slice(0, hintText.length - 1);
        if (line.includes(fragment)) expect(line, `w=${width}: ${JSON.stringify(hintText)}`).toContain(hintText);
      }
      expect(line.includes(" · ") && line.trimStart().startsWith("·"), `w=${width}`).toBe(false);
    }
  });
});

/* ------------------------------------------------------------------------- *
 * The spec's frames render through the fitter
 * ------------------------------------------------------------------------- */

describe("the spec's frames' footer bands", () => {
  // The bands `docs/hub-ui-spec.md`'s frames carry, at the band's 116
  // content columns (a 120-column window). The frames hold these exact strings,
  // so a change to the fitter — or to a page's slots — fails here first.
  const readout = (text: string): FooterHint => ({ text, group: "readout" });
  const action = (text: string): FooterHint => ({ text, group: "action" });
  const hint = (text: string, pinned = false): FooterHint => ({ text, group: "hint", pinned });
  const cases: Array<[string, string, FooterHint[], FooterHint[]]> = [
    ["R1", "Enter steer · x stop · m md          PgUp/PgDn · j scroll · o expand · l log · p pause · c copy · f full · Esc close", [ readout("705 lines · 100%"), action("Enter steer"), action("x stop"), action("m md") ], [ hint("PgUp/PgDn"), hint("j scroll"), hint("o expand"), hint("l log"), hint("p pause"), hint("c copy"), hint("f full"), hint("Esc close", true) ]],
    ["R2", "⏎ open run · s stop run · c copy                                         ↑↓ select · ⇥ activity · f full · Esc close", [ action("⏎ open run"), action("s stop run"), action("c copy") ], [ hint("↑↓ select"), hint("⇥ activity"), hint("f full"), hint("Esc close", true) ]],
    ["TD", "Enter steer · x stop · c copy diff              PgUp/PgDn · j scroll · l log · p pause · c copy · f full · Esc close", [ readout("701 lines · 100%"), action("Enter steer"), action("x stop"), action("c copy diff"), action("o collapse") ], [ hint("PgUp/PgDn"), hint("j scroll"), hint("l log"), hint("p pause"), hint("c copy"), hint("f full"), hint("Esc close", true) ]],
    ["SL", "42 lines · 100% · x stop                                 ↑↓ scroll · c copy tail · p pause agent · f full · Esc back", [ readout("42 lines · 100%"), action("x stop") ], [ hint("↑↓ scroll"), hint("c copy tail"), hint("p pause agent"), hint("f full"), hint("Esc back", true) ]],
    ["W", "3/5 agents · phase 2 of 4 · p pause run             ↑↓ item · ⏎ agent · l run log · s stop run · f full · Esc roster", [ readout("3/5 agents · phase 2 of 4"), action("p pause run") ], [ hint("↑↓ item"), hint("⏎ agent"), hint("l run log"), hint("s stop run"), hint("f full"), hint("Esc roster", true) ]],
    ["WA", "Enter steer · x stop · m md · s skip  PgUp/PgDn · j scroll · o expand · l log · p pause · c copy · f full · Esc back", [ readout("705 lines · 100%"), action("Enter steer"), action("x stop"), action("m md"), action("s skip"), action("r retry") ], [ hint("PgUp/PgDn"), hint("j scroll"), hint("o expand"), hint("l log"), hint("p pause"), hint("c copy"), hint("f full"), hint("Esc back", true) ]],
    ["SAL", "7 lines · 100% · x stop                                  ↑↓ scroll · c copy tail · p pause agent · f full · Esc back", [ readout("7 lines · 100%"), action("x stop") ], [ hint("↑↓ scroll"), hint("c copy tail"), hint("p pause agent"), hint("f full"), hint("Esc back", true) ]],
    ["L", "11 lines · 64% · s stop run                                              ↑↓ scroll · c copy tail · f full · Esc back", [ readout("11 lines · 64%"), action("s stop run") ], [ hint("↑↓ scroll"), hint("c copy tail"), hint("f full"), hint("Esc back", true) ]],
  ];

  it("render whole and flush right in every frame", () => {
    for (const [name, expected, left, right] of cases) {
      expect(footerBand({ width: 116, left, right }), name).toBe(expected);
      expect(visibleWidth(expected), name).toBe(116);
    }
  });
});

describe("Pi-native window chrome", () => {
  const text = (line: WorkflowCardLine) => line.map(segment => segment.text).join("");

  it("draws edge-to-edge horizontal borders with no box corners", () => {
    expect(frameEdge(12, PI_PANE_BOX, "top")).toBe("\u2594".repeat(12));
    expect(frameEdge(12, PI_PANE_BOX, "bottom")).toBe("\u2581".repeat(12));
    expect(splitEdge(24, 8, PI_PANE_BOX, "top")).toBe(`${"\u2594".repeat(9)}┬${"\u2594".repeat(14)}`);
    expect(splitEdge(24, 8, PI_PANE_BOX, "bottom")).toBe(`${"\u2581".repeat(9)}┴${"\u2581".repeat(14)}`);
  });

  it("renders a split window with horizontal edges, divider between panes, and space margins", () => {
    const panes = masterPaneGeometry(60);
    const lines = renderWindow({
      width: 60,
      box: PI_PANE_BOX,
      style: "pi",
      panes,
      title: " Agents ",
      rows: [
        { kind: "split", left: [{ text: "● explore" }], right: [{ text: "details" }] },
        { kind: "band" },
        { kind: "full", cells: [{ text: "footer" }] },
      ],
    });

    // Top border is edge-to-edge U+2594 upper block with toolPendingBg and no corners or title
    expect(text(lines[0])).toBe("\u2594".repeat(60));
    expect(lines[0][0]?.bg).toBe("toolPendingBg");
    expect(visibleWidth(text(lines[0]))).toBe(60);

    // Split content row: space margin on left, pane divider in middle, space margin on right (no │ on edges)
    expect(text(lines[1]).startsWith(" ")).toBe(true);
    expect(text(lines[1]).endsWith(" ")).toBe(true);
    expect(text(lines[1])).not.toMatch(/^│/);
    expect(text(lines[1])).not.toMatch(/│$/);
    expect(text(lines[1])).toContain("│"); // inner divider
    expect(visibleWidth(text(lines[1]))).toBe(60);

    // Band row: horizontal rule with ┴ aligned with inner divider
    expect(text(lines[2])).toBe(`${"─".repeat(21)}┴${"─".repeat(38)}`);
    expect(visibleWidth(text(lines[2]))).toBe(60);

    // Full row: space margins, no outer │
    expect(text(lines[3]).startsWith(" ")).toBe(true);
    expect(text(lines[3]).endsWith(" ")).toBe(true);
    expect(text(lines[3])).not.toContain("│");
    expect(visibleWidth(text(lines[3]))).toBe(60);

    // Bottom border is edge-to-edge U+2581 lower block with toolPendingBg across whole width
    expect(text(lines[4])).toBe("\u2581".repeat(60));
    expect(lines[4][0]?.bg).toBe("toolPendingBg");
    expect(visibleWidth(text(lines[4]))).toBe(60);
  });

  it("preserves outer vertical rails and corners when UNICODE_PANE_BOX is passed, even with style: pi", () => {
    const panes = masterPaneGeometry(60);
    const lines = renderWindow({
      width: 60,
      box: UNICODE_PANE_BOX,
      style: "pi",
      panes,
      title: " Agents ",
      rows: [
        { kind: "split", left: [{ text: "● explore" }], right: [{ text: "details" }] },
        { kind: "band" },
        { kind: "full", cells: [{ text: "footer" }] },
      ],
    });

    // Top border has rounded corners
    expect(text(lines[0])).toBe(`╭ Agents ${"─".repeat(12)}┬${"─".repeat(37)}╮`);
    expect(visibleWidth(text(lines[0]))).toBe(60);

    // Split content row: outer │ rails preserved
    expect(text(lines[1]).startsWith("│")).toBe(true);
    expect(text(lines[1]).endsWith("│")).toBe(true);
    expect(visibleWidth(text(lines[1]))).toBe(60);

    // Band row: outer │ rails preserved
    expect(text(lines[2]).startsWith("│")).toBe(true);
    expect(text(lines[2]).endsWith("│")).toBe(true);
    expect(text(lines[2])).toContain("┴");
    expect(visibleWidth(text(lines[2]))).toBe(60);

    // Full row: outer │ rails preserved
    expect(text(lines[3]).startsWith("│")).toBe(true);
    expect(text(lines[3]).endsWith("│")).toBe(true);
    expect(visibleWidth(text(lines[3]))).toBe(60);

    // Bottom border has rounded corners
    expect(text(lines[4])).toBe(`╰${"─".repeat(58)}╯`);
    expect(visibleWidth(text(lines[4]))).toBe(60);
  });
});

describe("segment background propagation", () => {
  it("propagates selectedBg across padding in split pane cells", () => {
    const lines = renderWindow({
      width: 60,
      box: PI_PANE_BOX,
      style: "pi",
      panes: { leftCellWidth: 20, pad: 1 },
      rows: [
        {
          kind: "split",
          left: [{ text: "selected agent", bg: "selectedBg" }],
          right: [{ text: "details" }],
        },
      ],
    });

    const splitRow = lines[1];
    // Leading space, text segment, and trailing padding of the left cell should all have bg: "selectedBg"
    const leftCellSegments = splitRow.slice(1, 4);
    expect(leftCellSegments[0]).toEqual({ text: " ", bg: "selectedBg" });
    expect(leftCellSegments[1]).toMatchObject({ text: "selected agent", bg: "selectedBg" });
    expect(leftCellSegments[2]?.bg).toBe("selectedBg");
  });

  it("propagates selectedBg across padding in full rows", () => {
    const lines = renderWindow({
      width: 60,
      box: PI_PANE_BOX,
      style: "pi",
      rows: [
        {
          kind: "full",
          cells: [{ text: "selected item", bg: "selectedBg" }],
        },
      ],
    });

    const fullRow = lines[1];
    expect(fullRow[1]).toEqual({ text: " ", bg: "selectedBg" });
    expect(fullRow[2]).toMatchObject({ text: "selected item", bg: "selectedBg" });
    expect(fullRow[3]?.bg).toBe("selectedBg");
  });
});

describe("clampMasterListWidth", () => {
  it("clamps to minimum 18 columns", () => {
    expect(clampMasterListWidth(100, 10)).toBe(18);
    expect(clampMasterListWidth(100, 18)).toBe(18);
    expect(clampMasterListWidth(100)).toBe(18);
  });

  it("clamps to maximum 50% of the window width", () => {
    expect(clampMasterListWidth(100, 60)).toBe(50);
    expect(clampMasterListWidth(80, 50)).toBe(40);
    expect(clampMasterListWidth(60, 40)).toBe(30);
  });

  it("allows requested widths between 18 and 50%", () => {
    expect(clampMasterListWidth(100, 25)).toBe(25);
    expect(clampMasterListWidth(100, 45)).toBe(45);
    expect(clampMasterListWidth(120, 50)).toBe(50);
  });

  it("falls back gracefully when total width is narrower than minimum", () => {
    expect(clampMasterListWidth(12)).toBeLessThan(18);
  });
});

describe("divider handle", () => {
  it("renders shaded glyphs in the middle rows of the divider bar", () => {
    const panes = masterPaneGeometry(60);
    const rows = Array.from({ length: 9 }, (_, i) => ({
      kind: "split" as const,
      left: [{ text: `item ${i}` }],
      right: [{ text: `detail ${i}` }],
    }));

    const lines = renderWindow({
      width: 60,
      box: UNICODE_PANE_BOX,
      panes,
      rows,
      dividerHandle: true,
    });

    // Top border is line 0. Body rows are lines 1 to 9.
    // In 9 rows, handle size is 3 (centered at rows 3, 4, 5 of the 9 body rows -> lines 4, 5, 6).
    const dividerChars = lines.slice(1, 10).map(line => {
      let col = 0;
      for (const seg of line) {
        if (col === 1 + panes.leftCellWidth) return seg.text;
        col += visibleWidth(seg.text);
      }
      return undefined;
    });

    expect(dividerChars[0]).toBe("│");
    expect(dividerChars[1]).toBe("│");
    expect(dividerChars[2]).toBe("│");
    expect(dividerChars[3]).toBe("▒");
    expect(dividerChars[4]).toBe("▒");
    expect(dividerChars[5]).toBe("▒");
    expect(dividerChars[6]).toBe("│");
    expect(dividerChars[7]).toBe("│");
    expect(dividerChars[8]).toBe("│");
  });

  it("renders active shaded glyph ▓ when dragging", () => {
    const panes = masterPaneGeometry(60);
    const rows = Array.from({ length: 5 }, (_, i) => ({
      kind: "split" as const,
      left: [{ text: `item ${i}` }],
      right: [{ text: `detail ${i}` }],
    }));

    const lines = renderWindow({
      width: 60,
      box: UNICODE_PANE_BOX,
      panes,
      rows,
      dividerHandle: { active: true },
    });

    const handleSegments = lines.flatMap(line => line.filter(seg => seg.text === "▓"));
    expect(handleSegments.length).toBeGreaterThan(0);
    expect(handleSegments[0]?.color).toBe("accent");
    expect(handleSegments[0]?.bold).toBe(true);
  });
});



import { describe, expect, it, vi } from "vitest";
import {
  DISABLE_TERMINAL_MOUSE,
  disableTerminalMouse,
  ENABLE_TERMINAL_MOUSE,
  enableTerminalMouse,
  parseTerminalMouseEvents,
} from "../src/ui/terminal-mouse.js";

/** SGR mouse report helper. */
const mouse = (button: number, release = false, x = 10, y = 5) => `\x1b[<${button};${x};${y}${release ? "m" : "M"}`;

describe("enable/disableTerminalMouse", () => {
  const regular = () => ({ mode: "regular", terminal: { write: vi.fn() } });

  it("captures in regular mode by writing the reporting sequences", () => {
    const tui = regular();
    expect(enableTerminalMouse(tui)).toBe(true);
    expect(tui.terminal.write).toHaveBeenCalledWith(ENABLE_TERMINAL_MOUSE);
  });

  it("does nothing in fullscreen mode (pi already dispatches wheel events)", () => {
    const tui = { mode: "fullscreen", terminal: { write: vi.fn() } };
    expect(enableTerminalMouse(tui)).toBe(false);
    expect(tui.terminal.write).not.toHaveBeenCalled();
  });

  it("degrades when the host cannot write", () => {
    expect(enableTerminalMouse(undefined)).toBe(false);
    expect(enableTerminalMouse({ mode: "regular" })).toBe(false);
    expect(enableTerminalMouse({ mode: "regular", terminal: {} })).toBe(false);
    expect(enableTerminalMouse({ mode: "regular", terminal: { write: () => { throw new Error("closed"); } } })).toBe(false);
  });

  it("restores the terminal, tolerating a missing or failing handle", () => {
    const tui = regular();
    disableTerminalMouse(tui);
    expect(tui.terminal.write).toHaveBeenCalledWith(DISABLE_TERMINAL_MOUSE);
    expect(() => disableTerminalMouse(undefined)).not.toThrow();
    expect(() => disableTerminalMouse({ terminal: { write: () => { throw new Error("closed"); } } })).not.toThrow();
  });
});

describe("parseTerminalMouseEvents", () => {
  const wheelDelta = (data: string) =>
    parseTerminalMouseEvents(data).reduce((sum, ev) => sum + (ev.type === "wheel" ? ev.wheelDelta ?? 0 : 0), 0);

  it("parses press, drag, and release events with coordinates", () => {
    const press = parseTerminalMouseEvents(mouse(0, false, 22, 10));
    expect(press).toEqual([{ type: "press", button: "left", x: 22, y: 10 }]);

    const drag = parseTerminalMouseEvents(mouse(32, false, 28, 10));
    expect(drag).toEqual([{ type: "drag", button: "left", x: 28, y: 10 }]);

    const release = parseTerminalMouseEvents(mouse(0, true, 28, 10));
    expect(release).toEqual([{ type: "release", button: "left", x: 28, y: 10 }]);
  });

  it("parses wheel events", () => {
    const up = parseTerminalMouseEvents(mouse(64, false, 15, 8));
    expect(up).toEqual([{ type: "wheel", button: "none", x: 15, y: 8, wheelDelta: -3 }]);

    const down = parseTerminalMouseEvents(mouse(65, false, 15, 8));
    expect(down).toEqual([{ type: "wheel", button: "none", x: 15, y: 8, wheelDelta: 3 }]);
  });

  it("keeps the wheel direction when modifiers are set", () => {
    expect(wheelDelta(mouse(68))).toBeLessThan(0);
    expect(wheelDelta(mouse(81))).toBeGreaterThan(0);
  });

  it("reports horizontal wheels with no vertical motion", () => {
    expect(wheelDelta(mouse(66))).toBe(0);
    expect(wheelDelta(mouse(67))).toBe(0);
    expect(parseTerminalMouseEvents(mouse(66))).toHaveLength(1);
  });

  it("sums several reports in one chunk (terminals batch)", () => {
    expect(wheelDelta(mouse(65) + mouse(65))).toBe(6);
    expect(wheelDelta(mouse(65) + mouse(64))).toBe(0);
    expect(parseTerminalMouseEvents(mouse(65) + mouse(0))).toHaveLength(2);
  });

  it("returns empty array for non-mouse and malformed input", () => {
    for (const data of ["", "hello", "\x1b[A", "\x1b[<abc;1;1M", "\x1b[<64;1;1"]) {
      expect(parseTerminalMouseEvents(data)).toEqual([]);
    }
  });

  it("finds a report embedded in other input", () => {
    const events = parseTerminalMouseEvents(`ab${mouse(65)}cd`);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "wheel", wheelDelta: 3 });
  });
});

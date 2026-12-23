/**
 * `/agents → Create new agent` names the generator after pi, not Claude (#491):
 * it runs on the session's own model, which is often not Claude.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import subagentsExtension from "../src/index.js";
import { ctx, type Hermetic, hermeticDir, makePi } from "./helpers/boot-extension.js";

let hermetic: Hermetic | undefined;

afterEach(() => {
  delete (globalThis as any)[Symbol.for("pi-subagents:manager")];
  hermetic?.restore();
  hermetic = undefined;
});

describe("/agents → Create new agent", () => {
  it("offers \"Generate with Pi\", not \"Generate with Claude\" (#491)", async () => {
    hermetic = hermeticDir({ settings: { schedulingEnabled: false } });
    const b = makePi();
    subagentsExtension(b.pi);
    const offered: Record<string, string[]> = {};
    const select = vi.fn(async (title: string, options: string[]) => {
      offered[title] = options;
      if (title === "Agents") return "Create new agent";
      if (title === "Choose location") return options[0];
      return undefined; // Leave at "Creation method": nothing is generated or written.
    });
    const commandContext = ctx({
      hasUI: true,
      ui: { notify: vi.fn(), select, setStatus: vi.fn(), setWidget: vi.fn(), addAutocompleteProvider: vi.fn() },
    });

    await b.commands.get("agents").handler("", commandContext);

    expect(offered["Creation method"]).toEqual(["Generate with Pi (recommended)", "Manual configuration"]);
  });
});

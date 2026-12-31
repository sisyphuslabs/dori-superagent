import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { hasUnsentText } from "../src/composer.ts";
import { freshnessTick } from "../src/freshness.ts";
import { depsFor, fakeClock, newWorld, sent, withState } from "./fakes.ts";

const recorded = (name: string): string =>
  readFileSync(join(import.meta.dir, "../../../../test/fixtures/screens", `${name}.txt`), "utf8");
const RULE = "─".repeat(40);
const box = (rows: string, top = RULE, bottom = RULE): string =>
  ` some output\n\n${top}\n${rows}\n${bottom}\n~/work/project • 0/1M\n`;

test.each([
  ["one line", recorded("omo-draft")],
  ["several lines", box("❯ first\n  second")],
  ["an empty first line", box("❯\n  second")],
  ["a pasted prompt and rule", box(`❯ from a screen:\n  ❯\n  ${RULE}\n  ❯`)],
  ["typed while a turn runs", box("❯ and then", "── • Running eval (5s • esc to interrupt) ────")],
  ["scrolled to its end", box("  row 4\n  row 5", "────── ↑ 3 more ──────")],
  ["scrolled to its start", box("❯ row 1\n  row 2", RULE, "────── ↓ 3 more ──────")],
])("unsent text in omo's input: %s", (_, screen) => {
  expect(hasUnsentText(screen)).toBe(true);
});

test.each([
  ["omo between turns", recorded("omo-idle-live-monitors")],
  ["omo in a turn", recorded("omo-turn")],
  ["omo with a dialog open", recorded("omo-dialog")],
  ["a message already sent, above an empty input", `${RULE}\n❯ sent before\n${box("❯ ")}`],
  ["a screen without the box", "Working (2m)\n❯ typed"],
])("no unsent text: %s", (_, screen) => {
  expect(hasUnsentText(screen)).toBe(false);
});

test("a silent lane with someone's unsent text in its input is named once and nothing is typed", async () => {
  const state = withState();
  try {
    const world = newWorld();
    world.panes = [{ pane_id: "w:p7", workspace_id: "w", agent: "omo", agent_status: "working" }];
    world.screen = recorded("omo-draft");
    const openedAt = "2026-01-01T12:00:00Z";
    const clock = fakeClock(Date.parse(openedAt) + 21 * 60_000);
    const deps = depsFor(world, clock, state.dir);
    const lane = { title: "t", thread: "none", brief: "/b.md", done: "file /done.md", openedAt };
    await deps.registry.write({ ...lane, key: "held", pane: "w:p7" });
    expect(await freshnessTick(deps, "/home/test")).toEqual([
      { kind: "warning", lane: "held", detail: "21 min silent, not nudged: unsent text stands in its input" },
    ]);
    expect(await freshnessTick(deps, "/home/test")).toEqual([]);
    expect(world.calls.filter((c) => c[2] === "send-text" || c[2] === "send-keys" || c[2] === "prompt")).toEqual([]);
    // The same silence with an empty input is nudged as before.
    world.screen = recorded("omo-turn");
    await deps.registry.write({ ...lane, key: "held", pane: "w:p7" });
    expect((await freshnessTick(deps, "/home/test")).map((act) => act.kind)).toEqual(["nudged"]);
    expect(sent(world)).toHaveLength(1);
  } finally {
    state.done();
  }
});

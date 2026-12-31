import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { Lane } from "../src/registry.ts";
import { type ReportKind, Reports } from "../src/reports.ts";
import { restoreLanes } from "../src/restore.ts";
import { sessionDirFor } from "../src/session-id.ts";
import { herdr, lane, restoreWorld, type RestoreWorld, sessionPath, sid, starts } from "./restore-world.ts";

// The engine holds a turn that was cut off until someone speaks. The word goes with the command that opens the lane, so it
// can neither reach another terminal nor go to a lane that is up.
let w: RestoreWorld;
beforeEach(() => {
  w = restoreWorld();
});
afterEach(() => w.state.done());

const AT = "2026-01-01T11:59:00.000Z";
const refused = { status: "not-done" as const, objection: { at: AT, reasons: ["no PR", "it's `dirty`"] } };
type Kind = {
  readonly over?: Partial<Lane>;
  readonly reports?: readonly (ReportKind | "stalled")[];
  readonly goal?: string;
  readonly torn?: true;
  readonly words: 0 | 1;
};
const KINDS: Readonly<Record<string, Kind>> = {
  working: { words: 1 },
  "working with a goal": { goal: "active", words: 1 },
  "after a milestone": { reports: ["milestone"], words: 1 },
  "with a refused claim": { over: refused, words: 1 },
  "with a refused done report": { over: refused, reports: ["done"], words: 1 },
  "with a question": { reports: ["question"], words: 0 },
  "with a blocker or a reached ceiling": { reports: ["blocker"], words: 0 },
  halted: { reports: ["halted"], words: 0 },
  "done by its report": { reports: ["done"], words: 0 },
  "seen as stalled": { reports: ["stalled"], words: 1 },
  "with a milestone after its question": { reports: ["question", "milestone"], words: 1 },
  "with a damaged journal": { torn: true, words: 0 },
  paused: { over: { status: "paused" }, words: 0 },
  "paused without a confirmation": { goal: "paused", words: 0 },
};
const setUp = async ({ over, reports = [], goal, torn }: Kind) => {
  await w.register(lane(1, over));
  const { stateDir } = w.deps().config;
  const journal = new Reports(stateDir);
  for (const [i, kind] of reports.entries()) {
    const at = Date.parse(AT) + i;
    if (kind !== "stalled") journal.report("lane-1", kind, "text", at);
    else
      journal.append({ type: "activity", key: "lane-1", at: new Date(at).toISOString(), state: kind, text: "quiet" });
  }
  if (torn) {
    mkdirSync(join(stateDir, "lanes", "lane-1"), { recursive: true });
    writeFileSync(join(stateDir, "lanes", "lane-1", "reports.jsonl"), "{\n");
  }
  if (!goal) return;
  const dir = join(sessionDirFor(w.deps().config.sessionsDir, "/repo"), "extensions", "goal");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${sid(1)}.json`), JSON.stringify({ version: 1, goal: { status: goal } }));
};
const PANES = {
  "whose pane is gone": [],
  "that herdr reopened bare": [{ id: "w1:p1", cmd: `/x/omo --session ${sessionPath(1)}` }],
  "that is alive": [{ id: "w1:p1", cmd: `omo --model m1 --session ${sid(1)}` }],
};
for (const [name, kind] of Object.entries(KINDS))
  for (const [place, panes] of Object.entries(PANES)) {
    const words = place === "that is alive" ? 0 : kind.words;
    test(`a lane ${name}, ${place}, gets ${words} words, however often restore runs`, async () => {
      await setUp(kind);
      const d = herdr(w, [...panes]);
      for (let i = 0; i < 3; i++) await restoreLanes(d, { paused: true });
      expect(starts(w).filter((line) => line.includes("[LEAD]"))).toHaveLength(words);
    });
  }

test("the word is one argument after the session, and says where the reasons of a refused claim are", async () => {
  await setUp({ over: refused, words: 1 });
  expect((await restoreLanes(herdr(w, []))).lines).toEqual(["OPENED lane-1 herdr:w1:p51"]);
  const [line = ""] = starts(w);
  expect(line).toStartWith(`omo --model m1 --session ${sid(1)} -- '[LEAD] `);
  expect(line).toContain("/lanes/lane-1.json. ");
  expect(line).not.toContain("dirty");
});

test("a lane that is not told to go on is named with the reason", async () => {
  await setUp({ reports: ["question"], words: 0 });
  expect(await restoreLanes(herdr(w, []))).toEqual({
    exitCode: 0,
    lines: ["OPENED lane-1 herdr:w1:p51, not told to go on: its last report is question"],
  });
});

test("a question asked after the plan was made keeps the word back, and the record says so", async () => {
  await setUp({ words: 0 });
  const d = herdr(w, []);
  const run: typeof d.run = async (argv, opts) => {
    if (argv[2] === "create") new Reports(d.config.stateDir).report("lane-1", "question", "which one?", Date.parse(AT));
    return d.run(argv, opts);
  };
  const why = "not told to go on: its last report is question";
  expect((await restoreLanes({ ...d, run })).lines).toEqual([`OPENED lane-1 herdr:w1:p51, ${why}`]);
  expect((await d.registry.read("lane-1"))?.history?.at(-1)?.note).toBe(`reopened in herdr:w1:p51; ${why}`);
});

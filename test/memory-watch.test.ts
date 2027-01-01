import { afterEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { startLane } from "../src/lanes.ts";
import { addNote, readNudges, type MemoryNote } from "../src/memory-notes.ts";
import {
  parseWatcherOutput,
  prefilterNotes,
  watchMemory,
  type WatchMatch,
  type WatchOpts,
  type WatchResult,
} from "../src/memory-watch.ts";
import { Refusal } from "../src/refusal.ts";
import { setup } from "./harness-setup.ts";

const mkNote = (overrides: Partial<MemoryNote> & { id: string; body: string }): MemoryNote => ({
  scope: "global",
  tags: [],
  active: true,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  ...overrides,
});

afterEach(() => {
  delete process.env["DORI_WATCHER_MODEL"];
});

describe("prefilterNotes", () => {
  const lane = { key: "lane-auth", cwd: "/repo/app" };

  test("includes active lane-scoped notes, excludes inactive and other-lane notes", () => {
    const notes = [
      mkNote({ id: "own-lane", scope: "lane:lane-auth", body: "completely unrelated words" }),
      mkNote({ id: "inactive-lane", scope: "lane:lane-auth", body: "auth login", active: false }),
      mkNote({ id: "other-lane", scope: "lane:other", body: "auth login oauth" }),
    ];
    expect(prefilterNotes(notes, "working on auth login oauth", lane).map((n) => n.id)).toEqual(["own-lane"]);
  });

  test("matches tags by exact term or all tag tokens without substring false positives", () => {
    const notes = [
      mkNote({ id: "short-ci", tags: ["ci"], body: "avoid force push" }),
      mkNote({ id: "compound", tags: ["rate-limit"], body: "tune burst cap" }),
      mkNote({ id: "miss-tag", tags: ["docker"], body: "prune images safely" }),
    ];
    expect(prefilterNotes(notes, "decision about rate limit handling", lane).map((n) => n.id)).toEqual(["compound"]);
    expect(prefilterNotes(notes, "fixing ci pipeline flakes", lane).map((n) => n.id)).toEqual(["short-ci"]);
  });

  test("matches >=2 body keywords or 1 keyword when body has only 1 significant token", () => {
    const notes = [
      mkNote({ id: "single-tok", body: "never use redis" }),
      mkNote({ id: "multi-tok", scope: "repo:app", body: "migrate postgres schema carefully" }),
      mkNote({ id: "zero-match", body: "terraform state lock" }),
    ];
    expect(prefilterNotes(notes, "check redis cache", lane).map((n) => n.id)).toEqual(["single-tok"]);
    expect(prefilterNotes(notes, "only postgres mentioned", lane)).toEqual([]);
    expect(prefilterNotes(notes, "postgres schema update", lane).map((n) => n.id)).toEqual(["multi-tok"]);
    expect(prefilterNotes(notes, "unrelated frontend css", lane)).toEqual([]);
  });
});

describe("parseWatcherOutput", () => {
  const allowed = new Set(["no-lint", "use-wal", "db-lock"]);

  test("parses column-zero NUDGE lines, skips fences/indents/bullets/quotes/NONE, deduplicates first wins", () => {
    const out = [
      "NONE",
      "```markdown",
      "NUDGE no-lint: inside backtick fence",
      "```",
      "~~~",
      "NUDGE use-wal: inside tilde fence",
      "~~~",
      "  NUDGE no-lint: indented line",
      "- NUDGE no-lint: bullet line",
      "* NUDGE use-wal: star bullet",
      "> NUDGE db-lock: blockquote",
      "NUDGE invented-id: unknown id ignored",
      "NUDGE no-lint:   ",
      "NUDGE no-lint: Do not run bun lint on mini-2.",
      "NUDGE no-lint: Duplicate second line ignored.",
      "NUDGE use-wal: Enable WAL mode before concurrent writes.",
    ].join("\n");
    expect(parseWatcherOutput(out, allowed)).toEqual([
      { noteId: "no-lint", nudge: "Do not run bun lint on mini-2." },
      { noteId: "use-wal", nudge: "Enable WAL mode before concurrent writes." },
    ]);
  });

  test("returns empty list on NONE-only output", () => {
    expect(parseWatcherOutput("NONE\n", allowed)).toEqual([]);
  });
});

describe("watchMemory", () => {
  test("rulesOnly delivers [MEMORY-NUDGE ...], records nudge, and skips on second run", async () => {
    const { w, d, brief } = setup();
    const lane = await startLane(d, "login-fix", brief, { group: "w1", cwd: d.store.root });
    w.panes.get(lane.paneId)!.status = "idle";
    w.panes.get(lane.paneId)!.screen = "running flaky login test suite";
    addNote(d.store.root, { id: "login-rule", tags: ["login"], body: "Always reset session cookies in login tests." });

    const first: WatchResult = await watchMemory(d, { rulesOnly: true });
    expect(first.checkedLanes).toBe(1);
    expect(first.evaluatedNotes).toBe(1);
    expect(first.skipped).toEqual([]);
    const match: WatchMatch | undefined = first.nudges[0];
    expect(match).toEqual({
      laneKey: "login-fix",
      noteId: "login-rule",
      nudge: "Always reset session cookies in login tests.",
      delivery: "DELIVERED",
    });
    expect(w.panes.get(lane.paneId)!.received.at(-1)).toBe(
      "[MEMORY-NUDGE login-rule] Always reset session cookies in login tests.",
    );
    expect(readNudges(d.store.root, "login-fix")).toHaveLength(1);

    const callsBefore = w.calls.length;
    const second = await watchMemory(d, { rulesOnly: true });
    expect(second).toEqual({ checkedLanes: 1, evaluatedNotes: 0, nudges: [], skipped: [] });
    expect(w.calls.length).toBe(callsBefore);
  });

  test("dryRun returns DRY_RUN without delivering or recording nudges", async () => {
    const { w, d, brief } = setup();
    const lane = await startLane(d, "dry-lane", brief, { group: "w1", cwd: d.store.root });
    w.panes.get(lane.paneId)!.status = "idle";
    addNote(d.store.root, { id: "dry-note", scope: "lane:dry-lane", body: "Check migration rollback path." });

    const opts: WatchOpts = { laneKey: "dry-lane", rulesOnly: true, dryRun: true };
    const res = await watchMemory(d, opts);
    expect(res.nudges).toEqual([
      {
        laneKey: "dry-lane",
        noteId: "dry-note",
        nudge: "Check migration rollback path.",
        delivery: "DRY_RUN",
      },
    ]);
    expect(w.panes.get(lane.paneId)!.received).toEqual([]);
    expect(readNudges(d.store.root, "dry-lane")).toEqual([]);
  });

  test("built-in watcher agent passes model, prompt vars, and skips LLM when prefilter is empty", async () => {
    const { w, d, brief } = setup();
    const lane = await startLane(d, "api-lane", brief, { group: "w1", cwd: d.store.root });
    w.panes.get(lane.paneId)!.status = "idle";
    w.panes.get(lane.paneId)!.screen = "debugging oauth login callback";
    addNote(d.store.root, { id: "unrelated-db", tags: ["postgres"], body: "Vacuum tables weekly." });

    const noMatch = await watchMemory(d);
    expect(noMatch).toEqual({ checkedLanes: 1, evaluatedNotes: 0, nudges: [], skipped: [] });
    expect(w.calls.filter((c) => c.cmd === "omo")).toHaveLength(0);

    addNote(d.store.root, { id: "oauth-tip", tags: ["oauth"], body: "Pin PKCE verifier length to 64 bytes." });
    process.env["DORI_WATCHER_MODEL"] = "env-watcher-model";
    w.reviewer = () => ({
      code: 0,
      stdout: "NUDGE oauth-tip: Keep PKCE verifier at 64 bytes in oauth callback.\nNUDGE fake-id: ignored",
    });

    const envRes = await watchMemory(d, { dryRun: true });
    expect(envRes.nudges).toHaveLength(1);
    expect(envRes.nudges[0]?.noteId).toBe("oauth-tip");
    const envCall = w.calls.findLast((c) => c.cmd === "omo")!;
    expect(envCall.argv.slice(0, 6)).toEqual(["-p", "--no-session", "--tools", "", "--model", "env-watcher-model"]);
    expect(envCall.argv.at(-1)).toContain("api-lane");
    expect(envCall.argv.at(-1)).toContain("oauth-tip");
    expect(envCall.argv.at(-1)).toContain("debugging oauth login callback");

    const explicitRes = await watchMemory(d, { model: "explicit-model" });
    expect(explicitRes.nudges[0]?.delivery).toBe("DELIVERED");
    const explicitCall = w.calls.findLast((c) => c.cmd === "omo")!;
    expect(explicitCall.argv.slice(4, 6)).toEqual(["--model", "explicit-model"]);
  });

  test("hooks.memoryWatcher substitutes {key}, {notes}, {context} and replaces built-in agent", async () => {
    const { w, d, brief } = setup();
    const lane = await startLane(d, "hook-lane", brief, { group: "w1", cwd: d.store.root });
    w.panes.get(lane.paneId)!.status = "idle";
    addNote(d.store.root, { id: "hook-note", scope: "lane:hook-lane", body: "Use strict schema checks." });
    writeFileSync(
      join(d.store.root, "config.json"),
      JSON.stringify({ hooks: { memoryWatcher: ["custom-watcher", "--lane", "{key}", "{notes}", "{context}"] } }),
    );
    w.reviewer = () => ({ code: 0, stdout: "NUDGE hook-note: Enforce strict schema checks now." });

    const res = await watchMemory(d);
    expect(res.nudges).toEqual([
      {
        laneKey: "hook-lane",
        noteId: "hook-note",
        nudge: "Enforce strict schema checks now.",
        delivery: "DELIVERED",
      },
    ]);
    expect(w.calls.some((c) => c.cmd === "omo")).toBe(false);
    const call = w.calls.find((c) => c.cmd === "custom-watcher")!;
    expect(call.argv[0]).toBe("--lane");
    expect(call.argv[1]).toBe("hook-lane");
    expect(call.argv[2]).toContain("hook-note");
    expect(call.argv[3]).toContain("Lane: hook-lane");
  });

  test("isolates watcher errors and screen read failures per lane and refuses closed/invalid laneKey", async () => {
    const { w, d, brief } = setup();
    const laneA = await startLane(d, "lane-a", brief, { group: "w1", cwd: d.store.root });
    const laneB = await startLane(d, "lane-b", brief, { group: "w1", cwd: d.store.root });
    w.panes.get(laneA.paneId)!.status = "idle";
    w.panes.get(laneB.paneId)!.status = "idle";
    // undefined screen makes herdr pane read exit 1; buildContext must recover cleanly
    w.panes.get(laneB.paneId)!.screen = undefined;
    addNote(d.store.root, { id: "note-a", scope: "lane:lane-a", body: "Rule for A." });
    addNote(d.store.root, { id: "note-b", scope: "lane:lane-b", body: "Rule for B." });

    w.reviewer = (argv) => {
      const promptText = argv.at(-1) ?? "";
      if (promptText.includes("lane-a")) return { code: 2, stdout: "", stderr: "rate limited\ndetails" };
      return { code: 0, stdout: "NUDGE note-b: Apply rule B." };
    };

    const res = await watchMemory(d);
    expect(res.checkedLanes).toBe(2);
    expect(res.skipped).toEqual(["lane-a: watcher exited 2: rate limited"]);
    expect(res.nudges).toEqual([
      { laneKey: "lane-b", noteId: "note-b", nudge: "Apply rule B.", delivery: "DELIVERED" },
    ]);

    await expect(watchMemory(d, { laneKey: "../bad" })).rejects.toThrow(Refusal);
    await expect(watchMemory(d, { laneKey: "missing-lane" })).rejects.toThrow(Refusal);
    laneA.status = "done";
    d.store.saveLane(laneA);
    await expect(watchMemory(d, { laneKey: "lane-a" })).rejects.toThrow(Refusal);
  });
});

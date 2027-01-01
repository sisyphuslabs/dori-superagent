import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.ts";
import { startLane } from "../src/lanes.ts";
import { parseNoteFile, readNudges, type MemoryNote } from "../src/memory-notes.ts";
import type { WatchResult } from "../src/memory-watch.ts";
import { Refusal } from "../src/refusal.ts";
import { setup } from "./harness-setup.ts";
import { captureIo } from "./inbox-setup.ts";

describe("dori note CRUD CLI", () => {
  test("add, list, list --all, show, retire and --json outputs", async () => {
    const { d } = setup();

    const add1 = await captureIo(() =>
      main(["note", "add", "no-force-push", "--text", "Never force push main", "--tags", "git, push , "], d),
    );
    expect(add1.code).toBe(0);
    expect(add1.out).toBe("NOTE_ADDED no-force-push scope=global");

    const add2 = await captureIo(() =>
      main(
        [
          "note",
          "add",
          "repo-rule",
          "--text",
          "Use bun test on mini",
          "--scope",
          "repo:dori-superagent",
          "--tags",
          "test,ci",
          "--json",
        ],
        d,
      ),
    );
    expect(add2.code).toBe(0);
    const added2 = JSON.parse(add2.out) as MemoryNote;
    expect(added2.id).toBe("repo-rule");
    expect(added2.scope).toBe("repo:dori-superagent");
    expect(added2.tags).toEqual(["test", "ci"]);
    expect(added2.active).toBe(true);

    const listText = await captureIo(() => main(["note", "list"], d));
    expect(listText.code).toBe(0);
    expect(listText.out).toContain("no-force-push");
    expect(listText.out).toContain("repo-rule");

    const listScoped = await captureIo(() => main(["note", "list", "--scope", "repo:dori-superagent", "--json"], d));
    const scoped = JSON.parse(listScoped.out) as MemoryNote[];
    expect(scoped.map((n) => n.id)).toEqual(["repo-rule"]);

    const shown = await captureIo(() => main(["note", "show", "no-force-push"], d));
    expect(shown.code).toBe(0);
    expect(parseNoteFile(shown.out).body).toBe("Never force push main");
    expect(parseNoteFile(shown.out).tags).toEqual(["git", "push"]);

    const shownJson = await captureIo(() => main(["note", "show", "no-force-push", "--json"], d));
    expect((JSON.parse(shownJson.out) as MemoryNote).id).toBe("no-force-push");

    const retired = await captureIo(() => main(["note", "retire", "no-force-push"], d));
    expect(retired.code).toBe(0);
    expect(retired.out).toBe("NOTE_RETIRED no-force-push");

    const activeAfter = await captureIo(() => main(["note", "list", "--json"], d));
    expect((JSON.parse(activeAfter.out) as MemoryNote[]).map((n) => n.id)).toEqual(["repo-rule"]);

    const allAfter = await captureIo(() => main(["note", "list", "--all", "--json"], d));
    const allNotes = JSON.parse(allAfter.out) as MemoryNote[];
    expect(allNotes.map((n) => [n.id, n.active])).toEqual([
      ["no-force-push", false],
      ["repo-rule", true],
    ]);
  });

  test("refuses missing or unknown subcommand, missing note, and invalid id", async () => {
    const { d } = setup();
    await expect(main(["note"], d)).rejects.toThrow(Refusal);
    await expect(main(["note", "bogus"], d)).rejects.toThrow(/unknown note command bogus/);
    await expect(main(["note", "add", "../escape", "--text", "bad"], d)).rejects.toThrow(Refusal);
    await expect(main(["note", "show", "does-not-exist"], d)).rejects.toThrow(Refusal);
    await expect(main(["note", "show", "../escape"], d)).rejects.toThrow(Refusal);
    await expect(main(["note", "retire", "does-not-exist"], d)).rejects.toThrow(Refusal);
  });
});

describe("dori note watch CLI", () => {
  test("dry-run JSON reports matches without delivering; live rules-only delivers once and deduplicates", async () => {
    const { w, d } = setup();
    const brief = join(d.store.root, "login-brief.md");
    writeFileSync(brief, "Refactor oauth login token refresh and session cookies.");
    const lane = await startLane(d, "auth-lane", brief, { group: "w1", cwd: d.store.root });
    const pane = w.panes.get(lane.sessionRef.id)!;
    pane.status = "idle";
    pane.received.length = 0;

    await captureIo(() =>
      main(
        [
          "note",
          "add",
          "oauth-cookies",
          "--text",
          "Keep SameSite=Lax on login session cookies",
          "--tags",
          "oauth,cookies",
        ],
        d,
      ),
    );

    const dry = await captureIo(() => main(["note", "watch", "--rules-only", "--dry-run", "--json"], d));
    expect(dry.code).toBe(0);
    const dryRes = JSON.parse(dry.out) as WatchResult;
    expect(dryRes.checkedLanes).toBe(1);
    expect(dryRes.nudges).toEqual([
      {
        laneKey: "auth-lane",
        noteId: "oauth-cookies",
        nudge: "Keep SameSite=Lax on login session cookies",
        delivery: "DRY_RUN",
      },
    ]);
    expect(pane.received).toEqual([]);
    expect(readNudges(d.store.root, "auth-lane")).toEqual([]);

    const live = await captureIo(() => main(["note", "watch", "--rules-only"], d));
    expect(live.code).toBe(0);
    expect(live.out).toContain("MEMORY_NUDGE auth-lane oauth-cookies DELIVERED: Keep SameSite=Lax");
    expect(live.out).toContain("MEMORY_WATCH checked=1 nudges=1 skipped=0");
    expect(pane.received).toHaveLength(1);
    expect(pane.received[0]).toContain("[MEMORY-NUDGE oauth-cookies]");
    expect(readNudges(d.store.root, "auth-lane").map((r) => r.noteId)).toEqual(["oauth-cookies"]);

    const second = await captureIo(() => main(["note", "watch", "--rules-only", "--json"], d));
    const secondRes = JSON.parse(second.out) as WatchResult;
    expect(secondRes.nudges).toEqual([]);
    expect(pane.received).toHaveLength(1);
  });
});

describe("dori duty --watch-memory", () => {
  test("triggers memory nudge after duty tick and skips when duty is stopped", async () => {
    const { w, d } = setup();
    const brief = join(d.store.root, "db-brief.md");
    writeFileSync(brief, "Run postgres migration for billing table.");
    const lane = await startLane(d, "db-lane", brief, { group: "w1", cwd: d.store.root });
    const pane = w.panes.get(lane.sessionRef.id)!;
    pane.status = "idle";
    pane.received.length = 0;

    await captureIo(() =>
      main(
        ["note", "add", "pg-lock", "--text", "Set lock_timeout before alter table", "--tags", "postgres,migration"],
        d,
      ),
    );

    await captureIo(() => main(["duty", "stop", "--text", "maintenance"], d));
    const stopped = await captureIo(() => main(["duty", "--once", "--watch-memory", "--rules-only"], d));
    expect(stopped.code).toBe(0);
    expect(stopped.out).toContain("DUTY stopped: maintenance");
    expect(stopped.out).not.toContain("DUTY_MEMORY");
    expect(pane.received).toEqual([]);

    await captureIo(() => main(["duty", "resume"], d));
    const resumed = await captureIo(() => main(["duty", "--once", "--watch-memory", "--rules-only"], d));
    expect(resumed.code).toBe(0);
    expect(resumed.out).toContain("DUTY_MEMORY db-lane pg-lock DELIVERED: Set lock_timeout before alter table");
    expect(pane.received).toHaveLength(1);
    expect(pane.received[0]).toContain("[MEMORY-NUDGE pg-lock]");
  });
});

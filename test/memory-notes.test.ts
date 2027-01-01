import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addNote,
  formatNoteFile,
  getNote,
  listNotes,
  notesDir,
  notesForContext,
  parseNoteFile,
  readNudges,
  recordNudge,
  retireNote,
  validateNoteId,
  validateScope,
  type MemoryNote,
  type NudgeRecord,
} from "../src/memory-notes.ts";
import { Refusal } from "../src/refusal.ts";

const dirs: string[] = [];

const makeRoot = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "dori-notes-"));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("formatNoteFile and parseNoteFile", () => {
  test("round-trips multiline body with colons, blank lines, and tags", () => {
    const note: MemoryNote = {
      id: "build-on-mini",
      scope: "repo:Developer/dori-superagent",
      tags: ["bun", "dori-mini-2"],
      body: "Always test on remote:\n\nurl: https://example.com:8443/ci\nNOTE: never run bun lint remotely",
      active: true,
      createdAt: "2026-12-22T07:00:00.000Z",
      updatedAt: "2026-12-22T07:05:00.000Z",
    };

    const text = formatNoteFile(note);
    expect(text).toContain("id: build-on-mini\n");
    expect(text).toContain("tags: bun, dori-mini-2\n");
    expect(parseNoteFile(text)).toEqual(note);
    expect(parseNoteFile(text.replace(/\n/g, "\r\n"))).toEqual(note);
  });

  test("round-trips empty tags and retired active=false", () => {
    const note: MemoryNote = {
      id: "empty-tags-1",
      scope: "global",
      tags: [],
      body: "Single line rule: keep files <= 250 lines.",
      active: false,
      createdAt: "2026-12-22T07:00:00.000Z",
      updatedAt: "2026-12-22T08:00:00.000Z",
    };
    const formatted = formatNoteFile(note);
    expect(formatted).toContain("tags:\n");
    expect(parseNoteFile(formatted)).toEqual(note);
  });

  test("rejects malformed note files", () => {
    expect(() => parseNoteFile("id: ok-1\nscope: global")).toThrow(Refusal);
    expect(() =>
      parseNoteFile("id: ok-1\nscope: global\ntags:\nactive: true\ncreatedAt: x\nupdatedAt: y\n\n   \n"),
    ).toThrow(Refusal);
    expect(() => parseNoteFile("bad-header-line\n\nbody")).toThrow(Refusal);
    expect(() =>
      parseNoteFile("id: ok-1\nscope: global\ntags:\nactive: maybe\ncreatedAt: x\nupdatedAt: y\n\nbody"),
    ).toThrow(Refusal);
  });
});

describe("validation", () => {
  test("validateNoteId rejects path traversal and invalid IDs", () => {
    expect(validateNoteId("ab")).toBe("ab");
    expect(validateNoteId("0-valid-note-123")).toBe("0-valid-note-123");
    for (const bad of ["", "a", "../escape", "foo/bar", "foo\\bar", "Upper-Case", "-leading", "a".repeat(62)]) {
      expect(() => validateNoteId(bad)).toThrow(Refusal);
    }
  });

  test("validateScope accepts global, repo:*, lane:* and rejects invalid/control chars", () => {
    expect(validateScope("global")).toBe("global");
    expect(validateScope("repo:dori-superagent")).toBe("repo:dori-superagent");
    expect(validateScope("repo:/Users/dev/my-app")).toBe("repo:/Users/dev/my-app");
    expect(validateScope("lane:fix-auth")).toBe("lane:fix-auth");
    for (const bad of [
      "",
      "other:abc",
      "repo:",
      "repo:   ",
      "lane:",
      "lane: padded",
      "global\nactive: false",
      "repo:foo\rbar",
      "lane:foo\x00bar",
    ]) {
      expect(() => validateScope(bad)).toThrow(Refusal);
    }
  });
});

describe("CRUD and listing", () => {
  test("addNote creates, updates preserving createdAt, lists, and retires notes", () => {
    const root = makeRoot();
    expect(notesDir(root)).toBe(join(root, "notes"));

    const t1 = Date.parse("2026-12-22T07:00:00.000Z");
    const t2 = Date.parse("2026-12-22T07:30:00.000Z");
    const t3 = Date.parse("2026-12-22T08:00:00.000Z");

    const created = addNote(root, { id: "zeta-rule", body: "  First body  ", tags: ["ops", " ops "] }, t1);
    expect(created).toEqual({
      id: "zeta-rule",
      scope: "global",
      tags: ["ops"],
      body: "First body",
      active: true,
      createdAt: "2026-12-22T07:00:00.000Z",
      updatedAt: "2026-12-22T07:00:00.000Z",
    });

    const updated = addNote(
      root,
      { id: "zeta-rule", body: "Updated body", scope: "repo:my-app", tags: ["ops", "ci"] },
      t2,
    );
    expect(updated.createdAt).toBe("2026-12-22T07:00:00.000Z");
    expect(updated.updatedAt).toBe("2026-12-22T07:30:00.000Z");
    expect(updated.scope).toBe("repo:my-app");

    addNote(root, { id: "alpha-rule", body: "Alpha body", scope: "global" }, t2);

    expect(listNotes(root).map((n) => n.id)).toEqual(["alpha-rule", "zeta-rule"]);
    expect(listNotes(root, { scope: "repo:my-app" }).map((n) => n.id)).toEqual(["zeta-rule"]);

    const retired = retireNote(root, "zeta-rule", t3);
    expect(retired.active).toBe(false);
    expect(retired.updatedAt).toBe("2026-12-22T08:00:00.000Z");

    expect(listNotes(root).map((n) => n.id)).toEqual(["alpha-rule"]);
    expect(listNotes(root, { includeRetired: true }).map((n) => n.id)).toEqual(["alpha-rule", "zeta-rule"]);
    expect(getNote(root, "zeta-rule")?.active).toBe(false);
    expect(getNote(root, "missing-id")).toBeUndefined();
    expect(getNote(root, "../escape")).toBeUndefined();
  });

  test("retireNote refuses missing note and addNote refuses empty body", () => {
    const root = makeRoot();
    expect(() => retireNote(root, "does-not-exist")).toThrow(Refusal);
    expect(() => addNote(root, { id: "empty-body", body: "   \n\t " })).toThrow(Refusal);
  });
});

describe("notesForContext", () => {
  test("matches global, lane:<key>, repo:<basename>, repo:<full-path>, and repo:<suffix>", () => {
    const root = makeRoot();
    addNote(root, { id: "n-global", body: "Global", scope: "global" });
    addNote(root, { id: "n-lane-hit", body: "Lane hit", scope: "lane:feat-x" });
    addNote(root, { id: "n-lane-miss", body: "Lane miss", scope: "lane:other" });
    addNote(root, { id: "n-repo-base", body: "Basename", scope: "repo:dori-superagent" });
    addNote(root, { id: "n-repo-full", body: "Full", scope: "repo:/Users/dev/Developer/dori-superagent" });
    addNote(root, { id: "n-repo-suffix", body: "Suffix", scope: "repo:Developer/dori-superagent" });
    addNote(root, { id: "n-repo-miss", body: "Miss", scope: "repo:other-repo" });
    addNote(root, { id: "n-retired", body: "Retired", scope: "global" });
    retireNote(root, "n-retired");

    const matched = notesForContext(root, {
      key: "feat-x",
      cwd: "/Users/dev/Developer/dori-superagent/",
    });
    expect(matched.map((n) => n.id)).toEqual(["n-global", "n-lane-hit", "n-repo-base", "n-repo-full", "n-repo-suffix"]);

    expect(notesForContext(root, {}).map((n) => n.id)).toEqual(["n-global"]);
  });
});

describe("nudges persistence", () => {
  test("readNudges and recordNudge persist records and reject unsafe lane keys", () => {
    const root = makeRoot();
    expect(readNudges(root, "lane-1")).toEqual([]);

    const rec1: NudgeRecord = { noteId: "build-on-mini", at: 1000, watermark: 900, message: "Use dori-mini-2" };
    const rec2: NudgeRecord = { noteId: "no-em-dash", at: 2000, watermark: 1500, message: "Avoid em dashes" };
    recordNudge(root, "lane-1", rec1);
    recordNudge(root, "lane-1", rec2);

    const file = join(notesDir(root), "nudges", "lane-1.json");
    expect(existsSync(file)).toBe(true);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual([rec1, rec2]);
    expect(readNudges(root, "lane-1")).toEqual([rec1, rec2]);

    for (const bad of ["", "../escape", "a/b", "a\\b", ".hidden", "has space"]) {
      expect(() => readNudges(root, bad)).toThrow(Refusal);
      expect(() => recordNudge(root, bad, rec1)).toThrow(Refusal);
    }
    expect(() => recordNudge(root, "lane-1", { ...rec1, noteId: "../bad" })).toThrow(Refusal);
  });
});

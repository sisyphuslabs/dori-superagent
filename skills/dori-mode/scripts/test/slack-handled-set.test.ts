/**
 * The handled set is the only thing standing between a Slack question and a duplicate answer: the Threads view reports a
 * reply as unread until the owner reads it in the app, so a receiver that forgets what it took asks the pane again.
 * These tests exercise the file the way production does — write, reload, and hand over against the same state dir.
 */
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { addHandled, readHandled } from "../src/messenger/handled-set.ts";

const withState = async (run: (stateDir: string) => Promise<void> | void): Promise<void> => {
  const dir = mkdtempSync(join(tmpdir(), "slack-handled-"));
  try {
    await run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

test("an id recorded by one pass is still known to the next process", () =>
  withState((stateDir) => {
    const file = join(stateDir, "slack-handled.json");
    addHandled(file, ["C1:100.2", "C1:100.3"]);
    expect([...readHandled(file)].sort()).toEqual(["C1:100.2", "C1:100.3"]);
  }));

test("a missing file reads as empty rather than failing", () =>
  withState((stateDir) => {
    expect(readHandled(join(stateDir, "never-written.json")).size).toBe(0);
  }));

test("a corrupt file reads as empty instead of throwing", () =>
  withState((stateDir) => {
    const file = join(stateDir, "slack-handled.json");
    addHandled(file, ["C1:1"]);
    // Written synchronously: `Bun.write` returns a promise and the read below is synchronous, so a fire-and-forget write
    // raced it and could pass without ever reading a corrupt file.
    writeFileSync(file, "{not json");
    expect(readHandled(file).size).toBe(0);
  }));

test("re-recording a known id does not grow the file", () =>
  withState((stateDir) => {
    const file = join(stateDir, "slack-handled.json");
    addHandled(file, ["C1:1"]);
    addHandled(file, ["C1:1"]);
    expect([...readHandled(file)]).toEqual(["C1:1"]);
  }));

test("the cap keeps the newest ids, so a busy channel does not forget this morning", () =>
  withState((stateDir) => {
    const file = join(stateDir, "slack-handled.json");
    addHandled(
      file,
      Array.from({ length: 2_100 }, (_, i) => `C1:${i}`),
    );
    const kept = [...readHandled(file)];
    expect(kept).toHaveLength(2_000);
    expect(kept.at(-1)).toBe("C1:2099");
    expect(kept[0]).toBe("C1:100");
  }));

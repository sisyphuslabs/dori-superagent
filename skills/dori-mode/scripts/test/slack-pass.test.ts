/**
 * What #31's gate left risky: a hand-over not written down until after the drain's wait (a restart in that minute hands
 * the reply over again), and a flush that drops a batch the disk refused. The same pass is what #31's other two cases
 * drive — a throw mid-pass, a refused write reaching onFail — so they live here with it.
 */
import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { defaultConfig } from "../src/config.ts";
import * as handledSet from "../src/messenger/handled-set.ts";
import type { ReplyLoop } from "../src/messenger/reply-loop.ts";
import { pendingPath, writePending } from "../src/messenger/room-state.ts";
import type { Inbound } from "../src/messenger/slack-inbound.ts";
import { runSlackPass, type SlackPassDeps, type SlackPassRun } from "../src/messenger/slack-pass.ts";

const OWNER = "U0OWNER01";
const CHANNEL = "C1";
const HANDLED = "slack-handled.json";
const OWED = `${CHANNEL}\u0000100.2`;

const withState = async (run: (dir: string) => Promise<void>): Promise<void> => {
  const dir = mkdtempSync(join(tmpdir(), "slack-pass-"));
  try {
    await run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const post = (ts: string): Inbound => ({
  source: "threads-view",
  channel: CHANNEL,
  ts,
  threadTs: "100.1",
  user: OWNER,
  text: "질문",
});

type Harness = { readonly deps: SlackPassDeps; readonly pass: SlackPassRun; readonly warned: string[] };

type Overrides = { readonly sleep?: () => Promise<void>; readonly stateDir?: string };

const harness = (stateDir: string, posts: readonly Inbound[], boundMs = 0, over: Overrides = {}): Harness => {
  const config = { ...defaultConfig(over.stateDir ?? stateDir), stateDir: over.stateDir ?? stateDir };
  const warned: string[] = [];
  const deps: SlackPassDeps = {
    config,
    clock: { now: () => Date.now(), sleep: over.sleep ?? (async () => {}) },
    ledger: {} as never,
    rts: {} as never,
    gate: { kind: "owner", ownerId: OWNER },
    env: {},
    print: () => {},
    log: () => {},
    warn: (m) => warned.push(m),
  };
  const pass: SlackPassRun = {
    self: { selfUserId: "UBOT" },
    slack: {} as never,
    replies: { enqueue: async () => true, stop: () => {} } as unknown as ReplyLoop,
    handled: new Set<string>(),
    boundMs,
    pollMs: 1,
    poll: async () => posts.map((p) => ({ ...p })),
  };
  return { deps, pass, warned };
};

const keysOnDisk = (stateDir: string): string[] => [...handledSet.readHandled(join(stateDir, HANDLED))];

test("a handed-over key is on disk when the drain's wait starts, not after it", () =>
  withState(async (stateDir) => {
    const pending = (messageId: string) => ({
      channel: CHANNEL,
      messageId,
      sessionPath: join(stateDir, "session.jsonl"),
      offset: 0,
    });
    const beats: string[][] = [];
    const { deps, pass } = harness(stateDir, [post("100.2")], 1_000, {
      sleep: async () => {
        writePending(pendingPath(stateDir, "slack"), beats.length > 2 ? [] : [pending("100.2")]);
        beats.push(keysOnDisk(stateDir));
      },
    });
    writePending(pendingPath(stateDir, "slack"), [pending("100.2")]);
    await runSlackPass(deps, pass, { value: Promise.resolve() }, new Set<string>([OWED]), async (i) => i.ts);
    expect(beats.length).toBeGreaterThan(2);
    expect(beats[0]).toEqual([`${CHANNEL}:100.2`]);
  }));

test("a pass that throws part-way still writes what it recorded", () =>
  withState(async (stateDir) => {
    const { deps, pass } = harness(stateDir, [post("100.2")]);
    await runSlackPass(deps, pass, { value: Promise.resolve() }, new Set<string>(), async () => {
      throw new Error("hand-over broke");
    });
    expect(keysOnDisk(stateDir)).toEqual([`${CHANNEL}:100.2`]);
  }));

test("a refused write reaches onFail instead of throwing out of the pass", () =>
  withState(async (stateDir) => {
    const { deps, pass, warned } = harness(stateDir, [post("100.2")], 0, { stateDir: "/dev/null/nope" });
    await runSlackPass(deps, pass, { value: Promise.resolve() }, new Set<string>(), async (i) => i.ts);
    expect(warned.join("\n")).toContain("slack handled-file write failed");
    expect(keysOnDisk(stateDir)).toEqual([]);
  }));

test("a write the disk refused is retried by the next flush", () =>
  withState(async (stateDir) => {
    const file = join(stateDir, HANDLED);
    const failing = handledSet.passKeys(new Set<string>());
    failing.take("C1:1");
    failing.flush("/dev/null/nope", () => {});
    failing.take("C1:2");
    failing.flush(file, () => {});
    expect(keysOnDisk(stateDir)).toEqual(["C1:1", "C1:2"]);
  }));

test("take answers false on a known key, and flush writes nothing when empty", () =>
  withState(async (stateDir) => {
    const file = join(stateDir, HANDLED);
    const passing = handledSet.passKeys(new Set<string>(["C1:1"]));
    expect(passing.take("C1:1")).toBe(false);
    let failed = "";
    passing.flush(file, (why) => (failed = why));
    expect(failed).toBe("");
    expect(readdirSync(stateDir)).toEqual([]);
  }));

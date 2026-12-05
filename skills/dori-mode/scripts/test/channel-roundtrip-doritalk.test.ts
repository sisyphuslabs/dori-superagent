/**
 * 도리톡's round trip, through the shared loop like every other messenger: a room post is handed to the pane, the pane
 * answers in its log, and the answer goes back to that room — and only that room — by running `doritalk-say --as <bot>`
 * with the answer as its single argument. The channel is the shipped `doritalkChannel`, so a regression in it (the body
 * splitter's limit, the failed-post notice) fails this round trip instead of passing beside it. The send budget and the
 * mode-word refusal are the channel's own rules and live in `doritalk-channel-rules.test.ts`.
 */
import { expect, test } from "bun:test";
import { readFileSync, watch } from "node:fs";
import { join } from "node:path";

import { doritalkChannel } from "../src/messenger/doritalk-channel.ts";
import { startReplyLoop } from "../src/messenger/reply-loop.ts";
import type { Ran, Runner } from "../src/run.ts";
import { ANSWER, config, laneRuntime, sessionLogIn, withState } from "./channel-fakes.ts";

const SAY = "/usr/local/bin/doritalk-say";
const BOUND_MS = 10_000;

/** The commands the channel actually ran, so a test can assert on what was sent and in what shape. */
const recordingChannel = (run: Runner, say = SAY) => {
  const sent: string[][] = [];
  const channel = doritalkChannel({
    say,
    run: async (argv, opts) => {
      const r = await run(argv, opts);
      sent.push([...argv]);
      return r;
    },
  });
  return { channel, sent };
};

/**
 * Resolves on the loop's own `posted …` line. That line is written after every part of the answer is sent, so it means
 * "this batch is done" — a signal taken from the first `doritalk-say` would let a test assert on part one of three.
 * The directory's real write event is what drives it; reading the file on a timer is the fixed polling this repo bans.
 */
const postedLine = (stateDir: string, needle: string): Promise<void> =>
  new Promise((resolve, reject) => {
    const log = join(stateDir, "doritalk-replies.log");
    const seen = (): boolean => {
      try {
        return readFileSync(log, "utf8").includes(needle);
      } catch {
        return false;
      }
    };
    const finish = (): void => {
      clearTimeout(bound);
      watcher.close();
      resolve();
    };
    const bound = setTimeout(() => {
      watcher.close();
      reject(new Error(`timed out waiting for the log line ${needle}`));
    }, BOUND_MS);
    const watcher = watch(stateDir, () => {
      if (seen()) finish();
    });
    if (seen()) finish();
  });

/** Resolves when the pending list is written empty, on the directory's real write event rather than a timer. */
const pendingEmptied = (stateDir: string): Promise<void> =>
  new Promise((resolve, reject) => {
    const pending = join(stateDir, "doritalk-reply-pending.json");
    const empty = (): boolean => {
      try {
        return (JSON.parse(readFileSync(pending, "utf8")) as unknown[]).length === 0;
      } catch {
        return false;
      }
    };
    const finish = (): void => {
      clearTimeout(bound);
      watcher.close();
      resolve();
    };
    const bound = setTimeout(() => {
      watcher.close();
      reject(new Error("the pending list was never emptied"));
    }, BOUND_MS);
    const watcher = watch(stateDir, () => {
      if (empty()) finish();
    });
    if (empty()) finish();
  });

test("도리톡: a room post reaches the pane, and the answer is posted back to that same bot's room", () =>
  withState(async (stateDir) => {
    const sessionLog = sessionLogIn(stateDir);
    const delivered: string[] = [];
    const run: Runner = async (): Promise<Ran> => ({ code: 0, out: "도리톡에 올렸어요", err: "" });
    const { channel, sent } = recordingChannel(run);
    const loop = startReplyLoop({
      channel,
      stateName: "doritalk",
      stateDir,
      config: config(stateDir),
      rts: laneRuntime(sessionLog, delivered),
      pollMs: 5,
    });
    try {
      expect(
        await loop.enqueue(
          { platform: "doritalk", room: "m_dori", messageId: "88", author: "지브", text: "빌드 다시 돌려봐" },
          sessionLog,
        ),
      ).toBe(true);
      await postedLine(stateDir, "posted 1 message(s) for 88");
    } finally {
      loop.stop();
    }
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toContain("방=m_dori msg=88");
    // The bot that was asked answers, in its own room, and nowhere else: one command, this bot, this text.
    expect(sent).toEqual([[SAY, "--as", "m_dori", ANSWER]]);
  }));

test("도리톡: an answer past the room's limit is posted in parts, not as one over-long body", () =>
  withState(async (stateDir) => {
    const sessionLog = sessionLogIn(stateDir);
    const delivered: string[] = [];
    const run: Runner = async (): Promise<Ran> => ({ code: 0, out: "도리톡에 올렸어요", err: "" });
    const { channel, sent } = recordingChannel(run);
    const loop = startReplyLoop({
      channel,
      stateName: "doritalk",
      stateDir,
      config: config(stateDir),
      rts: laneRuntime(sessionLog, delivered, "가".repeat(9_000)),
      pollMs: 5,
    });
    try {
      expect(
        await loop.enqueue(
          { platform: "doritalk", room: "m_dori", messageId: "90", author: "지브", text: "길게 답해봐" },
          sessionLog,
        ),
      ).toBe(true);
      await postedLine(stateDir, "for 90");
    } finally {
      loop.stop();
    }
    // The shipped channel's own limit is what cuts this, so a channel that lost it would send one huge command here.
    expect(sent).toHaveLength(3);
    for (const args of sent) expect((args[3] ?? "").length).toBeLessThanOrEqual(3900);
  }));

test("도리톡: a failed post says so in the room, is logged, and is not retried", () =>
  withState(async (stateDir) => {
    const sessionLog = sessionLogIn(stateDir);
    const delivered: string[] = [];
    const run: Runner = async (): Promise<Ran> => ({ code: 1, out: "", err: "hub 500" });
    const { channel, sent } = recordingChannel(run);
    const loop = startReplyLoop({
      channel,
      stateName: "doritalk",
      stateDir,
      config: config(stateDir),
      rts: laneRuntime(sessionLog, delivered),
      pollMs: 5,
    });
    try {
      expect(
        await loop.enqueue(
          { platform: "doritalk", room: "m_dori", messageId: "89", author: "지브", text: "빌드 다시 돌려봐" },
          sessionLog,
        ),
      ).toBe(true);
      await postedLine(stateDir, "post failed for 89");
      // The entry leaves the pending list, so no later pass can post it again; waiting on the file's own write event
      // (written right after the log line) is what proves it, and the loop stays up until then.
      await pendingEmptied(stateDir);
    } finally {
      loop.stop();
    }
    // A failed post is not retried: it may well have landed anyway, so a second attempt would put the answer in the
    // room twice. What must not happen is a silent drop — the room is told, the log records it.
    expect(sent).toHaveLength(2);
    expect(sent[0]).toEqual([SAY, "--as", "m_dori", ANSWER]);
    expect(sent[1]?.[3]).toContain("올리지 못했어요");
  }));

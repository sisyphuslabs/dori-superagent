/**
 * `drain` is the wait a one-shot pass makes for the answers it is owed, and it has a budget: after that it returns and
 * the pass ends without them. That branch was untestable with a clock tied to real time — it would mean waiting twenty
 * minutes — so it is driven here by a clock whose `now()` advances on every read.
 */
import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { runTelegramInbound } from "../src/cli-telegram.ts";
import {
  CHAT,
  CWD,
  advancingClock,
  config,
  noRunner,
  OWNER,
  paneSession,
  recorder,
  telegramEnv,
  TOPIC,
  withState,
} from "./telegram-fixtures.ts";

/**
 * A pane that takes the message and then never answers: it writes one non-answer line so the pending entry exists (the
 * reply loop only records one when the session log could be read), and then nothing more, so the answer never appears.
 */
const silentPane = (sessionLog: string) =>
  ({
    for: () => ({
      list: async () => [{ ref: { runtime: "hc", id: "t99" }, status: "idle" as const }],
      deliver: async () => {
        writeFileSync(sessionLog, `${JSON.stringify({ message: { role: "assistant", content: [] } })}\n`);
        return { kind: "delivered" as const };
      },
      probe: async () => ({
        status: "idle" as const,
        shellInFront: false,
        foreground: [{ name: "omo", argv: ["omo"], pid: 4242 }],
        cwd: CWD,
      }),
      read: async () => "",
    }),
  }) as never;

test("the drain gives up after its budget instead of waiting forever", () =>
  withState(async (stateDir) => {
    const sessionLog = paneSession(join(stateDir, "sessions"));
    const { http, sends } = recorder([
      {
        update_id: 601,
        message: {
          message_id: 55,
          from: { id: OWNER, is_bot: false, username: "지브" },
          chat: { id: CHAT, type: "supergroup" },
          is_topic_message: true,
          message_thread_id: TOPIC,
          text: "빌드 다시 돌려봐",
        },
      },
    ]);
    const clock = advancingClock();
    await runTelegramInbound(
      {
        config: config(stateDir),
        http,
        clock: clock as never,
        run: noRunner,
        env: telegramEnv(),
        rts: silentPane(sessionLog),
        pollMs: 5,
        die: (m: string) => {
          throw new Error(m);
        },
      },
      0,
    );

    // The fake clock is the witness: drain compares `now()` against its budget and returns only once it is spent, so a
    // final reading past DRAIN_MS proves the timeout branch ran. A wall-clock bound here would only measure machine load.
    expect(clock.now()).toBeGreaterThanOrEqual(20 * 60 * 1000);
    expect(sends()).toEqual([]);
  }));

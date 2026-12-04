/**
 * The telegram receiver's hand-over cases: a media-only message says what arrived, and an edit of an already-answered
 * message is never answered twice. Each waits on the event it means, so a receiver that dies fails the test rather than
 * passing it with empty lists.
 */
import { expect, test } from "bun:test";
import { join } from "node:path";

import { runTelegramInbound } from "../src/cli-telegram.ts";
import {
  CHAT,
  config,
  crashFails,
  handOver,
  noRunner,
  offsetSaved,
  OWNER,
  paneRuntime,
  paneSession,
  recorder,
  telegramEnv,
  TOPIC,
  withState,
} from "./telegram-fixtures.ts";

test("a media-only message tells the lane what arrived instead of an empty body", () =>
  withState(async (stateDir) => {
    const sessionLog = paneSession(join(stateDir, "sessions"));
    const delivered: string[] = [];
    const { http } = recorder([
      {
        update_id: 501,
        message: {
          message_id: 88,
          from: { id: OWNER, is_bot: false, username: "지브" },
          chat: { id: CHAT, type: "supergroup" },
          is_topic_message: true,
          message_thread_id: TOPIC,
          voice: { file_id: "F_VOICE" },
        },
      },
    ]);
    const { finished, settle } = crashFails();
    const handed = handOver(delivered);
    void runTelegramInbound(
      {
        config: config(stateDir),
        http,
        clock: {
          now: () => Date.now(),
          sleep: async (ms) => {
            await Bun.sleep(Math.min(ms, 5));
          },
        },
        run: noRunner,
        env: telegramEnv(),
        rts: paneRuntime(sessionLog, delivered),
        pollMs: 5,
        die: (m: string) => {
          throw new Error(m);
        },
      },
      0,
    ).catch(settle);
    await Promise.race([handed, finished]);

    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toContain("voice F_VOICE");
    expect(delivered[0]).not.toContain("원문은 위 세션기록에서 읽으세요");
  }));

test("an edit of a message already handed over is never answered a second time", () =>
  withState(async (stateDir) => {
    const sessionLog = paneSession(join(stateDir, "sessions"));
    const delivered: string[] = [];
    const { http, sends } = recorder([
      {
        update_id: 502,
        edited_message: {
          message_id: 99,
          from: { id: OWNER, is_bot: false, username: "지브" },
          chat: { id: CHAT, type: "supergroup" },
          is_topic_message: true,
          message_thread_id: TOPIC,
          text: "빌드 다시 돌려봐 (고침)",
        },
      },
    ]);
    const { finished, settle } = crashFails();
    void runTelegramInbound(
      {
        config: config(stateDir),
        http,
        clock: {
          now: () => Date.now(),
          sleep: async (ms) => {
            await Bun.sleep(Math.min(ms, 5));
          },
        },
        run: noRunner,
        env: telegramEnv(),
        rts: paneRuntime(sessionLog, delivered),
        pollMs: 5,
        die: (m: string) => {
          throw new Error(m);
        },
      },
      0,
    ).catch(settle);
    // An idle wait proves nothing: the receiver must have run (the poll offset saved past this update) and still posted
    // nothing. Without the offset assertion a receiver that crashed on start passes with empty lists.
    await Promise.race([offsetSaved(stateDir), finished]);

    expect(delivered).toHaveLength(0);
    expect(sends()).toHaveLength(0);
  }));

/**
 * An edit of a message that is still waiting for its answer is the owner correcting himself, so it is handed over: the
 * answer to the pre-edit text would be an answer to a question he no longer asked. An edit of a message already answered
 * is only printed — answering it again would post a second answer to the same question.
 */
import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { runTelegramInbound } from "../src/cli-telegram.ts";
import type { Pending } from "../src/messenger/room-state.ts";
import {
  CHAT,
  config,
  crashFails,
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

const edited = (updateId: number, messageId: number, text: string) => ({
  update_id: updateId,
  edited_message: {
    message_id: messageId,
    from: { id: OWNER, is_bot: false, username: "지브" },
    chat: { id: CHAT, type: "supergroup" },
    is_topic_message: true,
    message_thread_id: TOPIC,
    text,
  },
});

const pendingEntry = (sessionLog: string, messageId: string, offset: number): Pending => ({
  channel: String(CHAT),
  messageId,
  sessionPath: sessionLog,
  offset,
  author: "지브",
  text: "빌드 다시 돌려봐",
});

test("an edit of a message already answered is printed and never handed over", () =>
  withState(async (stateDir) => {
    const sessionLog = paneSession(join(stateDir, "sessions"));
    const delivered: string[] = [];
    const { http } = recorder([edited(701, 300, "빌드 다시 돌려봐 (고침)")]);
    const { finished, settle } = crashFails();
    void runTelegramInbound(
      {
        config: config(stateDir),
        http,
        clock: { now: () => Date.now(), sleep: async (ms) => void (await Bun.sleep(Math.min(ms, 5))) },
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
    await Promise.race([offsetSaved(stateDir), finished]);

    expect(delivered).toEqual([]);
  }));

test("an edit of a message still waiting for its answer is handed over", () =>
  withState(async (stateDir) => {
    const sessionLog = paneSession(join(stateDir, "sessions"));
    // The original message was handed over and is still pending: the pane has not answered yet.
    writeFileSync(join(stateDir, "telegram-reply-pending.json"), JSON.stringify([pendingEntry(sessionLog, "300", 0)]));
    const delivered: string[] = [];
    const { http } = recorder([edited(702, 300, "빌드 다시 돌려봐 — node 22 말고 20 으로")]);
    const { finished, settle } = crashFails();
    void runTelegramInbound(
      {
        config: config(stateDir),
        http,
        clock: { now: () => Date.now(), sleep: async (ms) => void (await Bun.sleep(Math.min(ms, 5))) },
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
    await Promise.race([offsetSaved(stateDir), finished]);

    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toContain("node 22 말고 20");
  }));

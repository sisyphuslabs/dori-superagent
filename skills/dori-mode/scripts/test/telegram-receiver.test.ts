/**
 * The telegram receiver's edge cases, each pinned to a failure a review found: a media-only message must tell the lane
 * what arrived (an empty body makes it read a log that never had it), an edit must not be answered again, and a pending
 * entry left by a crashed earlier run must be cleared so this run never posts the previous answer into the room.
 */
import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { runTelegramInbound } from "../src/cli-telegram.ts";
import {
  CHAT,
  clock,
  config,
  noRunner,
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
    let settle: () => void = () => {};
    const finished = new Promise<void>((resolve) => {
      settle = resolve;
    });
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
    ).then(settle);
    await Promise.race([finished, Bun.sleep(10_000)]);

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
    let settle: () => void = () => {};
    const finished = new Promise<void>((resolve) => {
      settle = resolve;
    });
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
    ).then(settle);
    await Promise.race([finished, Bun.sleep(5_000)]);

    expect(delivered).toHaveLength(0);
    expect(sends()).toHaveLength(0);
  }));

test("a pending entry left by an earlier run is cleared, so this run never answers it", () =>
  withState(async (stateDir) => {
    const sessionLog = paneSession(join(stateDir, "sessions"));
    // A crashed earlier run left a message waiting; its `offset` points into a log this run did not write, so answering
    // it would post whatever the pane said last into the owner's chat.
    writeFileSync(
      join(stateDir, "telegram-reply-pending.json"),
      JSON.stringify([
        { channel: CHAT, messageId: "999", sessionPath: sessionLog, offset: 0, author: "지브", text: "옛 메시지" },
      ]),
    );
    const delivered: string[] = [];
    const sent: string[] = [];
    const { http, sends } = recorder(
      [
        {
          update_id: 503,
          message: {
            message_id: 100,
            from: { id: OWNER, is_bot: false, username: "지브" },
            chat: { id: CHAT, type: "supergroup" },
            is_topic_message: true,
            message_thread_id: TOPIC,
            text: "빌드 다시 돌려봐",
          },
        },
      ],
      (text) => sent.push(text),
    );
    let settle: () => void = () => {};
    const finished = new Promise<void>((resolve) => {
      settle = resolve;
    });
    void runTelegramInbound(
      {
        config: config(stateDir),
        http,
        clock,
        run: noRunner,
        env: telegramEnv(),
        rts: paneRuntime(sessionLog, delivered),
        pollMs: 5,
        die: (m: string) => {
          throw new Error(m);
        },
      },
      0,
    ).then(settle);
    await Promise.race([finished, Bun.sleep(10_000)]);

    expect(sends()).toHaveLength(1);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toContain("msg=100");
    expect(JSON.parse(readFileSync(join(stateDir, "telegram-reply-pending.json"), "utf8"))).toEqual([]);
  }));

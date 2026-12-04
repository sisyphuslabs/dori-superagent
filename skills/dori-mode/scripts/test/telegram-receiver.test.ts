/**
 * The telegram channel's own rules and the receiver's edge cases, each pinned to a failure a review found: a plain
 * group must not carry `message_thread_id` (Telegram rejects it, losing the answer), a forum topic keeps it, an
 * answer quoting `$(` must still post, a media-only message must say what arrived, an edit is never answered
 * twice, and a pending entry from a crashed earlier run is cleared.
 */
import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { runTelegramInbound } from "../src/cli-telegram.ts";
import type { Http, HttpRequest, HttpResponse } from "../src/messenger/http.ts";
import { Telegram } from "../src/messenger/telegram.ts";
import { postAnswer } from "../src/messenger/channel.ts";
import { MAX_TELEGRAM_CHARS, telegramChannel } from "../src/messenger/telegram-channel.ts";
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

/** A client that only records what a channel posts, for the channel's own rules. */
const ok = (body: unknown): HttpResponse => ({ status: 200, headers: {}, body: JSON.stringify(body) });

const channelRecorder = () => {
  const sent: Record<string, unknown>[] = [];
  const http: Http = async (req: HttpRequest) => {
    sent.push(JSON.parse(String(req.body)) as Record<string, unknown>);
    return ok({ ok: true, result: { message_id: 1 } });
  };
  return { sent, channel: telegramChannel(new Telegram(http, { now: () => 0, sleep: async () => {} }, "t")) };
};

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

test("a plain group message carries no message_thread_id: General is not a thread there", async () => {
  const { sent, channel } = channelRecorder();
  // telegram-inbound stamps `thread = 1` on General and on every non-forum group.
  await channel.post({ platform: "telegram", room: "-100123", messageId: "1", thread: "1" }, "답", true);
  expect(sent[0]).not.toHaveProperty("message_thread_id");
  expect(sent[0]).toMatchObject({ chat_id: -100123, text: "답" });
});

test("a real forum topic keeps its message_thread_id", async () => {
  const { sent, channel } = channelRecorder();
  await channel.post({ platform: "telegram", room: "-100123", messageId: "1", thread: "12" }, "답", true);
  expect(sent[0]).toMatchObject({ chat_id: -100123, message_thread_id: 12 });
});

test("an answer quoting $( is posted, only that sequence rewritten, and code spans kept", async () => {
  const { sent, channel } = channelRecorder();
  await channel.post(
    { platform: "telegram", room: "42", messageId: "1" },
    "실행은 $(whoami) 이고 `code` 는 그대로",
    true,
  );
  expect(sent).toHaveLength(1);
  expect(String(sent[0]?.["text"])).toContain("$ (whoami)");
  expect(String(sent[0]?.["text"])).not.toContain("$(");
  expect(String(sent[0]?.["text"])).toContain("`code`");
});

test("an answer past Telegram's 4096 limit is split into two sends", async () => {
  const { sent, channel } = channelRecorder();
  expect(channel.limit).toBe(MAX_TELEGRAM_CHARS);
  await postAnswer(
    channel,
    { platform: "telegram", room: "42", messageId: "1" },
    "가".repeat(MAX_TELEGRAM_CHARS + 100),
  );
  expect(sent).toHaveLength(2);
  expect(String(sent[0]?.["text"])).toContain("…(이어서)");
  expect(String(sent[1]?.["text"])).not.toContain("…(이어서)");
});

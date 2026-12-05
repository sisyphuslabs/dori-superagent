/**
 * The telegram channel's own rules, each pinned to a failure a review found: a plain group must not carry
 * `message_thread_id` (Telegram rejects it, losing the answer), a forum topic keeps it, an answer quoting `$(` must
 * still post, and one past 4096 characters is split instead of refused. The receiver's own end-to-end cases live in
 * `telegram-inbound-e2e.test.ts`.
 */
import { expect, test } from "bun:test";

import { postAnswer } from "../src/messenger/channel.ts";
import type { Http, HttpRequest, HttpResponse } from "../src/messenger/http.ts";
import { MAX_TELEGRAM_CHARS, telegramChannel } from "../src/messenger/telegram-channel.ts";
import { Telegram } from "../src/messenger/telegram.ts";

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
  // Through postAnswer, which is the path production uses: it applies the channel's format before splitting, so a
  // rewrite can never push a part past the limit.
  await postAnswer(
    channel,
    { platform: "telegram", room: "42", messageId: "1" },
    "실행은 $(whoami) 이고 `code` 는 그대로",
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

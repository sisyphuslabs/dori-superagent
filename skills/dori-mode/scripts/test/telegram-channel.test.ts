/**
 * The telegram channel's own rules, each pinned to a failure a review found: a plain group message must not carry
 * `message_thread_id` (Telegram rejects it and the answer is lost), a media-only message must tell the lane what
 * arrived instead of pointing at a log that never had it, and an answer quoting `$(` must still be posted.
 */
import { expect, test } from "bun:test";

import { telegramChannel } from "../src/messenger/telegram-channel.ts";
import type { Http, HttpRequest, HttpResponse } from "../src/messenger/http.ts";
import { Telegram } from "../src/messenger/telegram.ts";

const ok = (body: unknown): HttpResponse => ({ status: 200, headers: {}, body: JSON.stringify(body) });

const recorder = () => {
  const sent: Record<string, unknown>[] = [];
  const http: Http = async (req: HttpRequest) => {
    sent.push(JSON.parse(String(req.body)) as Record<string, unknown>);
    return ok({ ok: true, result: { message_id: 1 } });
  };
  return { sent, channel: telegramChannel(new Telegram(http, { now: () => 0, sleep: async () => {} }, "t")) };
};

test("a plain group message carries no message_thread_id: General is not a thread there", async () => {
  const { sent, channel } = recorder();
  // telegram-inbound stamps `thread = 1` on General and on every non-forum group.
  await channel.post({ platform: "telegram", room: "-100123", messageId: "1", thread: "1" }, "답", true);
  expect(sent[0]).not.toHaveProperty("message_thread_id");
  expect(sent[0]).toMatchObject({ chat_id: -100123, text: "답" });
});

test("a real forum topic keeps its message_thread_id", async () => {
  const { sent, channel } = recorder();
  await channel.post({ platform: "telegram", room: "-100123", messageId: "1", thread: "12" }, "답", true);
  expect(sent[0]).toMatchObject({ chat_id: -100123, message_thread_id: 12 });
});

test("an answer quoting $( is posted, with the look-alike that keeps it readable", async () => {
  const { sent, channel } = recorder();
  await channel.post({ platform: "telegram", room: "42", messageId: "1" }, "실행은 $(whoami) 로 확인", true);
  expect(sent).toHaveLength(1);
  expect(String(sent[0]?.["text"])).toContain("$ (whoami)");
  expect(String(sent[0]?.["text"])).not.toContain("$(");
});

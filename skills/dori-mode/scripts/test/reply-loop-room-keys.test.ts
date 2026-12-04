/**
 * A message id is unique inside its room only. Two rooms that happen to share one — a Telegram chat id and a Discord
 * snowflake can — collided when the sets were keyed by the bare id: the second message was dropped from pending, its
 * answer counted as already posted, and the owed set matched the wrong room.
 */
import { expect, test } from "bun:test";

import { batches } from "../src/messenger/reply-loop.ts";

const pending = (channel: string, messageId: string, offset: number) => ({
  channel,
  thread: undefined,
  sessionPath: "/s",
  offset,
  messageId,
});

test("the same message id in two rooms is two messages, not one", () => {
  const b = batches([pending("chat-a", "10", 1), pending("chat-b", "10", 2)] as never);
  expect(b).toHaveLength(2);
  expect(b.map((x) => x.room).sort()).toEqual(["chat-a", "chat-b"]);
});

test("two messages in one room still batch into one answer", () => {
  const b = batches([pending("chat-a", "10", 1), pending("chat-a", "11", 2)] as never);
  expect(b).toHaveLength(1);
  expect(b[0]?.replyTo).toBe("11");
});

/**
 * Slack's threads live inside the channel's id, so the channel alone is not the conversation. Two questions in two
 * threads of one channel used to form one batch: one answer was posted into the newest thread and the other was dropped.
 */
import { expect, test } from "bun:test";

import { batches } from "../src/messenger/reply-loop.ts";

const pending = (thread: string | undefined, messageId: string, offset: number) => ({
  channel: "C1",
  thread,
  sessionPath: "/s",
  offset,
  replyTo: messageId,
  ownFrom: offset,
  messageId,
});

test("two threads in one channel are two batches, each answered in its own thread", () => {
  const b = batches([pending("100.1", "100.2", 10), pending("200.1", "200.2", 20)] as never);
  expect(b).toHaveLength(2);
  expect(b.map((x) => x.replyTo).sort()).toEqual(["100.2", "200.2"]);
});

test("several messages in one thread are still one batch, answered once at the newest", () => {
  const b = batches([pending("100.1", "100.2", 10), pending("100.1", "100.3", 20)] as never);
  expect(b).toHaveLength(1);
  expect(b[0]?.replyTo).toBe("100.3");
  expect(b[0]?.items.map((i) => i.offset)).toEqual([10, 20]);
});

test("a channel with no threads stays one batch, as Discord's plain messages are", () => {
  const b = batches([pending(undefined, "1", 10), pending(undefined, "2", 20)] as never);
  expect(b).toHaveLength(1);
  expect(b[0]?.replyTo).toBe("2");
});

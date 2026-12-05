/**
 * Two rooms that happen to share a message id are two messages, not one. The sets that make that true — the duplicate
 * filter in `enqueue`, `posted`, `done` and the receiver's `owed` — were keyed by the bare id, so a same-numbered message
 * in another room was dropped from pending, its answer counted as posted, or the drain matched the wrong entry.
 *
 * This drives `startReplyLoop` itself: `batches()` alone would pass on the old code, because it already grouped by room.
 */
import { expect, test } from "bun:test";

import type { Channel } from "../src/messenger/channel.ts";
import { promptOf, roomWhere } from "../src/messenger/channel.ts";
import { startReplyLoop } from "../src/messenger/reply-loop.ts";
import { config, laneRuntime, sessionLogIn, withState } from "./channel-fakes.ts";

/** A channel that only records where each answer went, so the assertions are about rooms. */
const recordingChannel = () => {
  const posts: { room: string; messageId: string; text: string }[] = [];
  const channel: Channel = {
    platform: "telegram",
    prompt: (m, sessionPath) =>
      promptOf({ where: roomWhere("텔레 수신", m, "채팅"), m, sessionPath, answerHint: "답" }),
    post: async (t, part) => {
      posts.push({ room: t.room, messageId: t.messageId, text: part });
      return [t.room];
    },
  };
  return { posts, channel };
};

const waitFor = async (what: () => boolean, withinMs = 8_000): Promise<void> => {
  const deadline = Date.now() + withinMs;
  while (!what()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await Bun.sleep(5);
  }
};

test("the same message id in two rooms is answered twice, once per room", () =>
  withState(async (stateDir) => {
    const sessionLog = sessionLogIn(stateDir);
    const delivered: string[] = [];
    const { posts, channel } = recordingChannel();
    const loop = startReplyLoop({
      channel,
      stateName: "tworoom",
      stateDir,
      config: config(stateDir),
      rts: laneRuntime(sessionLog, delivered),
      pollMs: 5,
    });
    try {
      await loop.enqueue(
        { platform: "telegram", room: "chat-a", messageId: "10", author: "지브", text: "첫째" },
        sessionLog,
      );
      await loop.enqueue(
        { platform: "telegram", room: "chat-b", messageId: "10", author: "지브", text: "둘째" },
        sessionLog,
      );
      await waitFor(() => posts.length >= 2);
    } finally {
      loop.stop();
    }

    expect(posts.map((p) => p.room).sort()).toEqual(["chat-a", "chat-b"]);
  }));

test("a message enqueued while another room's answer is pending is not dropped", () =>
  withState(async (stateDir) => {
    const sessionLog = sessionLogIn(stateDir);
    const delivered: string[] = [];
    const { posts, channel } = recordingChannel();
    const loop = startReplyLoop({
      channel,
      stateName: "tworoom-mid",
      stateDir,
      config: config(stateDir),
      rts: laneRuntime(sessionLog, delivered),
      pollMs: 5,
    });
    try {
      await loop.enqueue(
        { platform: "telegram", room: "chat-a", messageId: "10", author: "지브", text: "첫째" },
        sessionLog,
      );
      await loop.enqueue(
        { platform: "telegram", room: "chat-b", messageId: "10", author: "지브", text: "둘째" },
        sessionLog,
      );
      await waitFor(() => posts.length >= 2);
    } finally {
      loop.stop();
    }

    expect(posts.map((p) => p.room).sort()).toEqual(["chat-a", "chat-b"]);
  }));

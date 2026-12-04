/**
 * The two isolation rules the shared loop must keep: one message gets one answer even when the loop passes over it
 * again, and a messenger's loop never posts a message that belongs to another messenger.
 */
import { expect, test } from "bun:test";

import { Discord } from "../src/messenger/discord.ts";
import { discordChannel } from "../src/messenger/discord-channel.ts";
import type { Http, HttpRequest } from "../src/messenger/http.ts";
import { startReplyLoop } from "../src/messenger/reply-loop.ts";
import { Telegram } from "../src/messenger/telegram.ts";
import { bodyOf, config, laneRuntime, recorder, sessionLogIn, withState } from "./channel-fakes.ts";

const quiet = { now: () => 0, sleep: async () => {} };

const discordLoop = (http: Http, stateDir: string, sessionLog: string, delivered: string[]) =>
  startReplyLoop({
    channel: discordChannel(new Discord(http, quiet, "t")),
    stateName: "discord",
    stateDir,
    config: config(stateDir),
    rts: laneRuntime(sessionLog, delivered),
    pollMs: 5,
  });

test("one message gets one answer, posted once as a reply to the message that asked", () =>
  withState(async (stateDir) => {
    const sessionLog = sessionLogIn(stateDir);
    const delivered: string[] = [];
    const { http, posting, posts } = recorder();
    const loop = discordLoop(http, stateDir, sessionLog, delivered);
    try {
      const sent = await loop.enqueue(
        { platform: "discord", room: "c1", messageId: "10", author: "지브", text: "빌드 다시 돌려봐" },
        sessionLog,
      );
      expect(sent).toBe(true);
      await Promise.race([posting, Bun.sleep(5_000)]);
    } finally {
      loop.stop();
    }
    expect(posts()).toHaveLength(1);
    expect(bodyOf(posts()[0] as HttpRequest)["message_reference"]).toEqual({
      message_id: "10",
      fail_if_not_exists: false,
    });
  }));

test("a message handed over a second time after its answer was posted is not posted again", () =>
  withState(async (stateDir) => {
    const sessionLog = sessionLogIn(stateDir);
    const delivered: string[] = [];
    const { http, posting, posts } = recorder();
    const loop = discordLoop(http, stateDir, sessionLog, delivered);
    const message = {
      platform: "discord" as const,
      room: "c1",
      messageId: "10",
      author: "지브",
      text: "빌드 다시 돌려봐",
    };
    try {
      expect(await loop.enqueue(message, sessionLog)).toBe(true);
      await Promise.race([posting, Bun.sleep(5_000)]);
      // The same message arrives again (a retried gateway event, a second gateway connection): one answer, one post.
      expect(await loop.enqueue(message, sessionLog)).toBe(true);
      await Bun.sleep(300);
    } finally {
      loop.stop();
    }
    expect(posts()).toHaveLength(1);
  }));

test("a message for one messenger is never posted by another messenger's loop", () =>
  withState(async (stateDir) => {
    const sessionLog = sessionLogIn(stateDir);
    const delivered: string[] = [];
    const discord = recorder();
    const telegram = recorder();
    const rts = laneRuntime(sessionLog, delivered);
    const dLoop = discordLoop(discord.http, stateDir, sessionLog, delivered);
    const tLoop = startReplyLoop({
      channel: {
        platform: "telegram",
        prompt: () => "텔레 수신",
        post: async (t, part) => [String(await new Telegram(telegram.http, quiet, "t").send({ chatId: t.room }, part))],
      },
      stateName: "telegram",
      stateDir,
      config: config(stateDir),
      rts,
      pollMs: 5,
    });
    try {
      const sent = await tLoop.enqueue(
        { platform: "telegram", room: "42", messageId: "7", author: "지브", text: "빌드 다시 돌려봐" },
        sessionLog,
      );
      expect(sent).toBe(true);
      await Promise.race([telegram.posting, Bun.sleep(5_000)]);
    } finally {
      dLoop.stop();
      tLoop.stop();
    }
    expect(telegram.posts()).toHaveLength(1);
    expect(bodyOf(telegram.posts()[0] as HttpRequest)["chat_id"]).toBe("42");
    expect(discord.posts()).toHaveLength(0);
  }));

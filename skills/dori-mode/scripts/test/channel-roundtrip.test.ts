/**
 * The round trip every messenger must get right, run for each one through the shared loop: a room post is handed to
 * the pane, the pane writes an answer in its session log, and that answer lands in the room it came from — once, as a
 * reply to the message that asked, and nowhere else. Each messenger's own client is a fake HTTP recorder, so a
 * regression in the shared part (the pane's log found wrongly, the answer read past, a post to the wrong room) fails
 * here instead of in the room.
 */
import { expect, test } from "bun:test";

import type { Channel, RoomMessage } from "../src/messenger/channel.ts";
import { promptOf, roomWhere } from "../src/messenger/channel.ts";
import { Discord } from "../src/messenger/discord.ts";
import { discordChannel } from "../src/messenger/discord-channel.ts";
import { telegramChannel } from "../src/messenger/telegram-channel.ts";
import type { Http, HttpRequest } from "../src/messenger/http.ts";
import { startReplyLoop } from "../src/messenger/reply-loop.ts";
import { Slack } from "../src/messenger/slack.ts";
import { Telegram } from "../src/messenger/telegram.ts";
import { bodyOf, config, laneRuntime, recorder, sessionLogIn, withState } from "./channel-fakes.ts";

const quiet = { now: () => 0, sleep: async () => {} };

/**
 * Each messenger's channel: the real shipped one where it exists, built from its own client, so the shared loop is
 * exercised exactly as production runs it. Slack's channel ships in its own PR, so it is built here from its client.
 */
const slackChannel = (slack: Slack): Channel => ({
  platform: "slack",
  prompt: (m: RoomMessage, sessionPath: string) =>
    promptOf({ where: roomWhere("슬랙 수신", m, "채널"), m, sessionPath, answerHint: "슬랙으로 올라갑니다" }),
  post: async (t, part) => [(await slack.post(t.room, part, t.thread)).ts],
});

type Case = {
  readonly name: string;
  readonly channel: (http: Http) => Channel;
  readonly room: string;
  readonly roomIn: (req: HttpRequest) => string;
};

const cases: readonly Case[] = [
  {
    name: "discord",
    channel: (http) => discordChannel(new Discord(http, quiet, "t")),
    room: "c1",
    roomIn: (req) => /\/channels\/([^/]+)\/messages/.exec(String(req.url))?.[1] ?? "",
  },
  {
    name: "telegram",
    channel: (http) => telegramChannel(new Telegram(http, quiet, "t")),
    room: "42",
    roomIn: (req) => String(bodyOf(req)["chat_id"]),
  },
  {
    name: "slack",
    channel: (http) => slackChannel(new Slack(http, quiet, { token: "t" })),
    room: "C1",
    roomIn: (req) => String(bodyOf(req)["channel"]),
  },
];

for (const c of cases) {
  test(`${c.name}: a room post is handed to the pane and the answer lands back in that room, once`, () =>
    withState(async (stateDir) => {
      const sessionLog = sessionLogIn(stateDir);
      const delivered: string[] = [];
      const { http, posting, posts } = recorder();
      const loop = startReplyLoop({
        channel: c.channel(http),
        stateName: c.name,
        stateDir,
        config: config(stateDir),
        rts: laneRuntime(sessionLog, delivered),
        pollMs: 5,
      });
      try {
        const sent = await loop.enqueue(
          {
            platform: c.name as Channel["platform"],
            room: c.room,
            messageId: "10",
            author: "지브",
            text: "빌드 다시 돌려봐",
          },
          sessionLog,
        );
        expect(sent).toBe(true);
        await Promise.race([posting, Bun.sleep(5_000)]);
      } finally {
        loop.stop();
      }
      expect(delivered).toHaveLength(1);
      expect(delivered[0]).toContain("msg=10");
      expect(delivered[0]).toContain(c.room);
      expect(delivered[0]).toContain("답 하나로만");
      expect(posts()).toHaveLength(1);
      expect(String(posts()[0]?.body)).toContain(
        "빌드는 node 22 로 올리면 다시 돈다. 로그의 ESM 경고는 원인이 아니다.",
      );
      expect(c.roomIn(posts()[0] as HttpRequest)).toBe(c.room);
    }));
}

/**
 * 도리톡's round trip, through the shared loop like every other messenger: a room post is handed to the pane, the pane
 * answers in its log, and the answer goes back to that room — and only that room — by running `doritalk-say --as <bot>`
 * with the answer as its single argument. 도리톡 posts through a command rather than an HTTP client, which is why its
 * channel is built over a runner here.
 */
import { expect, test } from "bun:test";

import type { Channel, RoomMessage } from "../src/messenger/channel.ts";
import { promptOf, roomWhere } from "../src/messenger/channel.ts";
import { startReplyLoop } from "../src/messenger/reply-loop.ts";
import type { Ran, Runner } from "../src/run.ts";
import { config, laneRuntime, sessionLogIn, withState } from "./channel-fakes.ts";

const ANSWER = "빌드는 node 22 로 올리면 다시 돈다. 로그의 ESM 경고는 원인이 아니다.";

/** 도리톡's channel: the room is a bot's own room, and the answer is that bot's next post. */
const doritalkChannel = (
  run: Runner,
  say = "/usr/local/bin/doritalk-say",
): Channel & { readonly waitForPost: () => Promise<void> } => {
  const posted: string[][] = [];
  let signal: () => void = () => {};
  const postedOnce = new Promise<void>((resolve) => {
    signal = resolve;
  });
  return {
    platform: "doritalk",
    prompt: (m: RoomMessage, sessionPath: string) =>
      promptOf({ where: roomWhere("도리톡 수신", m, "방"), m, sessionPath, answerHint: "도리톡으로 올라갑니다" }),
    post: async (t, part) => {
      posted.push([say, "--as", t.room, part]);
      await run([say, "--as", t.room, part]);
      signal();
      return [t.room];
    },
    waitForPost: async () => await postedOnce,
  } as Channel & { readonly waitForPost: () => Promise<void> };
};

test("도리톡: a room post reaches the pane, and the answer is posted back to that same bot's room", () =>
  withState(async (stateDir) => {
    const sessionLog = sessionLogIn(stateDir);
    const delivered: string[] = [];
    const calls: string[][] = [];
    const run: Runner = async (argv): Promise<Ran> => {
      calls.push([...argv]);
      return { code: 0, out: "도리톡에 올렸어요", err: "" };
    };
    const channel = doritalkChannel(run);
    const loop = startReplyLoop({
      channel,
      stateName: "doritalk",
      stateDir,
      config: config(stateDir),
      rts: laneRuntime(sessionLog, delivered),
      pollMs: 5,
    });
    try {
      const sent = await loop.enqueue(
        { platform: "doritalk", room: "m_dori", messageId: "88", author: "지브", text: "빌드 다시 돌려봐" },
        sessionLog,
      );
      expect(sent).toBe(true);
      await Promise.race([channel.waitForPost(), Bun.sleep(5_000)]);
    } finally {
      loop.stop();
    }
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toContain("방=m_dori msg=88");
    // The bot that was asked answers, in its own room, and nowhere else: one command, this bot, this text.
    expect(calls).toEqual([["/usr/local/bin/doritalk-say", "--as", "m_dori", ANSWER]]);
  }));

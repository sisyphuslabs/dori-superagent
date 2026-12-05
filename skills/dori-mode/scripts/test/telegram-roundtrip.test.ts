/**
 * Telegram's round trip end to end: a poll returns one owner message, the receiver hands it to the room's pane, and the
 * pane's answer is sent back into that same chat — in the topic it came from — and nowhere else. The HTTP client is a
 * recorder, so this pins the whole receiver (`runTelegramInbound`), not only the channel shape. The pane, the state dir
 * and the chat constants come from `telegram-fixtures.ts`, so this test cannot drift from the receiver tests.
 */
import { expect, test } from "bun:test";
import { join } from "node:path";

import { runTelegramInbound } from "../src/cli-telegram.ts";
import {
  ANSWER,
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

test("텔레그램: a polled message reaches the pane, and the answer lands in that chat's topic, once", () =>
  withState(async (stateDir) => {
    const sessionLog = paneSession(join(stateDir, "sessions"));
    const delivered: string[] = [];
    const sent: string[] = [];
    const { http, answered, sends } = recorder(
      [
        {
          update_id: 500,
          message: {
            message_id: 77,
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
    // The answer's own send is the event: the run never settles in this mode, and a run that dies must fail the test.
    const run = runTelegramInbound(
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
    );
    await Promise.race([answered, run.then(() => Promise.reject(new Error("the receiver stopped before answering")))]);

    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toContain(`채팅=${CHAT}`);
    expect(delivered[0]).toContain("msg=77");
    expect(sent).toEqual([ANSWER]);
    expect(sends()).toHaveLength(1);
    expect(sends()[0]).toMatchObject({ chat_id: CHAT, message_thread_id: TOPIC, text: ANSWER });
  }));

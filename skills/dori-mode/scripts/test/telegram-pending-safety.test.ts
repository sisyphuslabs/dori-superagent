/**
 * What the receiver does with a pending list it did not write: an entry whose answer can no longer be read must never be
 * posted, and one whose answer is still on its way must survive a restart. Both wait on the event they mean, so a
 * receiver that dies fails the test instead of passing it with empty lists.
 */
import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { runTelegramInbound } from "../src/cli-telegram.ts";
import {
  CHAT,
  clock,
  config,
  crashFails,
  noRunner,
  OWNER,
  paneRuntime,
  paneSession,
  posted,
  recorder,
  telegramEnv,
  TOPIC,
  withState,
} from "./telegram-fixtures.ts";

test("a pending entry pointing past the end of its log is dropped, never posted", () =>
  withState(async (stateDir) => {
    const sessionLog = paneSession(join(stateDir, "sessions"));
    // A crashed earlier run left an entry whose offset is beyond anything in the log: there is no answer to read there,
    // and posting it would send whatever the pane happens to write last into the owner's chat. An entry whose pane simply
    // has not written yet is a different shape and is kept (the next test).
    writeFileSync(
      sessionLog,
      `${JSON.stringify({ message: { role: "assistant", content: [{ type: "text", text: "답" }] } })}\n`,
    );
    writeFileSync(
      join(stateDir, "telegram-reply-pending.json"),
      JSON.stringify([
        { channel: CHAT, messageId: "999", sessionPath: sessionLog, offset: 9_999, author: "지브", text: "옛 메시지" },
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
    const { finished, settle } = crashFails();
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
    ).catch(settle);
    await Promise.race([posted(sent), finished]);

    // Exactly one answer, for the message this run received: the stale 999 was never answered.
    expect(sends()).toHaveLength(1);
    expect(sends()[0]).toMatchObject({ text: "답", message_thread_id: TOPIC });
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toContain("msg=100");
    expect(JSON.parse(readFileSync(join(stateDir, "telegram-reply-pending.json"), "utf8"))).toEqual([]);
    expect(readFileSync(join(stateDir, "telegram-replies.log"), "utf8")).toContain("dropped a pending answer for 999");
  }));

test("an entry whose answer is still on its way survives a restart", () =>
  withState(async (stateDir) => {
    const sessionLog = paneSession(join(stateDir, "sessions"));
    // The pane had already written a line when the process died, so there is a real answer to read past the offset.
    writeFileSync(
      sessionLog,
      `${JSON.stringify({ message: { role: "assistant", content: [{ type: "text", text: "답" }] } })}\n`,
    );
    writeFileSync(
      join(stateDir, "telegram-reply-pending.json"),
      JSON.stringify([
        { channel: CHAT, messageId: "999", sessionPath: sessionLog, offset: 0, author: "지브", text: "옛 메시지" },
      ]),
    );
    const delivered: string[] = [];
    const sent: string[] = [];
    const { http, answered, sends } = recorder([], (text) => sent.push(text));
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

    expect(sends()).toHaveLength(1);
    expect(sent).toEqual(["답"]);
    expect(delivered).toEqual([]);
  }));

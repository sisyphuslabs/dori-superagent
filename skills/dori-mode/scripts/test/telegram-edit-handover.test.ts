/**
 * An edit is printed and never handed over, whether or not its original was answered: re-handing it over skips the first
 * answer (a second hand-over replaces the pending entry's offset) and asks the pane twice. The owner sees the answer to
 * the text he sent before the edit.
 *
 * Both halves are asserted, not just the silence. A gate moved above the `console.log` silences the hand-over and the
 * print together, so the contract "printed, never handed over" would read as satisfied while the owner's edit vanished
 * without a trace; the INBOUND line is the only place an edit is seen.
 */
import { expect, spyOn, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { runTelegramInbound } from "../src/cli-telegram.ts";
import type { Pending } from "../src/messenger/room-state.ts";
import {
  CHAT,
  config,
  crashFails,
  noRunner,
  offsetSaved,
  OWNER,
  paneRuntime,
  paneSession,
  recorder,
  telegramEnv,
  TOPIC,
  withState,
} from "./telegram-fixtures.ts";

const edited = (updateId: number, messageId: number, text: string) => ({
  update_id: updateId,
  edited_message: {
    message_id: messageId,
    from: { id: OWNER, is_bot: false, username: "지브" },
    chat: { id: CHAT, type: "supergroup" },
    is_topic_message: true,
    message_thread_id: TOPIC,
    text,
  },
});

const pendingEntry = (sessionLog: string, messageId: string, offset: number): Pending => ({
  channel: String(CHAT),
  messageId,
  sessionPath: sessionLog,
  offset,
  author: "지브",
  text: "빌드 다시 돌려봐",
});

/** Capture, one-shot run, restore, then the edit's own INBOUND line: the spy never outlives `run`. */
const printedEditLine = async (run: () => Promise<void>): Promise<string> => {
  const said: string[] = [];
  const spy = spyOn(console, "log").mockImplementation((line: unknown) => {
    said.push(String(line));
  });
  try {
    await run();
  } finally {
    spy.mockRestore();
  }
  const printed = said.filter((l) => l.startsWith("INBOUND edit:"));
  expect(printed).toHaveLength(1);
  return printed[0] as string;
};

const oneShot =
  (stateDir: string, http: ReturnType<typeof recorder>["http"], sessionLog: string, delivered: string[]) =>
  async (): Promise<void> => {
    const { finished, settle } = crashFails();
    void runTelegramInbound(
      {
        config: config(stateDir),
        http,
        clock: { now: () => Date.now(), sleep: async (ms) => void (await Bun.sleep(Math.min(ms, 5))) },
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
    await Promise.race([offsetSaved(stateDir), finished]);
  };

test("an edit of a message already answered is printed and never handed over", () =>
  withState(async (stateDir) => {
    const sessionLog = paneSession(join(stateDir, "sessions"));
    const delivered: string[] = [];
    const { http } = recorder([edited(701, 300, "빌드 다시 돌려봐 (고침)")]);
    const line = await printedEditLine(oneShot(stateDir, http, sessionLog, delivered));

    expect(line).toContain(`INBOUND edit:topic ${CHAT} ${TOPIC}`);
    expect(line).toContain("mid=300");
    expect(delivered).toEqual([]);
  }));

test("an edit of a message still waiting for its answer is not handed over either", () =>
  withState(async (stateDir) => {
    const sessionLog = paneSession(join(stateDir, "sessions"));
    writeFileSync(join(stateDir, "telegram-reply-pending.json"), JSON.stringify([pendingEntry(sessionLog, "300", 0)]));
    const delivered: string[] = [];
    const { http } = recorder([edited(702, 300, "빌드 다시 돌려봐 — node 22 말고 20 으로")]);
    const line = await printedEditLine(oneShot(stateDir, http, sessionLog, delivered));

    expect(line).toContain(`INBOUND edit:topic ${CHAT} ${TOPIC}`);
    expect(line).toContain("mid=300");
    expect(delivered).toEqual([]);
  }));

/**
 * One event, one WARN. A thrown hand-over and a refused hand-over are different events with different causes, and they used
 * to collapse into one `undefined`: the catch returned it and the refusal branch caught it too, so one exception printed
 * two lines and the second named a cause that had not happened.
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { runTelegramInbound } from "../src/cli-telegram.ts";
import type { Http, HttpRequest } from "../src/messenger/http.ts";
import type { ChosenRuntimes } from "../src/run.ts";
import {
  CHAT,
  CWD,
  config,
  noRunner,
  ok,
  OWNER,
  paneSession,
  telegramEnv,
  TOPIC,
  withState,
} from "./telegram-fixtures.ts";

const oneMessagePoller = () => {
  let polls = 0;
  const http: Http = async (req: HttpRequest) => {
    const method = req.url.split("/").pop() ?? "";
    if (method === "getUpdates") {
      polls += 1;
      if (polls > 1) return ok({ ok: true, result: [] });
      return ok({
        ok: true,
        result: [
          {
            update_id: 900,
            message: {
              message_id: 77,
              from: { id: OWNER, is_bot: false },
              chat: { id: CHAT, type: "supergroup" },
              is_topic_message: true,
              message_thread_id: TOPIC,
              text: "빌드 다시 돌려봐",
            },
          },
        ],
      });
    }
    return ok({ ok: true, result: true });
  };
  return http;
};

/** A pane that exists and is idle, so `handOver` runs; `deliver` decides what it does. */
const paneDelivering = (deliver: () => Promise<{ kind: string }>) =>
  ({
    for: () => ({
      list: async () => [{ ref: { runtime: "hc", id: "t99" }, status: "idle" as const }],
      deliver,
      probe: async () => ({
        status: "idle" as const,
        shellInFront: false,
        foreground: [{ name: "omo", argv: ["omo"], pid: 4242 }],
        cwd: CWD,
      }),
      read: async () => "",
    }),
  }) as unknown as ChosenRuntimes;

const runAndCapture = async (stateDir: string, rts: ChosenRuntimes): Promise<string[]> => {
  paneSession(join(stateDir, "sessions"));
  const said: string[] = [];
  const original = console.log;
  console.log = (line: string) => said.push(String(line));
  try {
    await runTelegramInbound(
      {
        config: config(stateDir),
        http: oneMessagePoller(),
        clock: { now: () => Date.now(), sleep: async (ms) => void (await Bun.sleep(Math.min(ms, 3))) },
        run: noRunner,
        env: telegramEnv(),
        rts,
        pollMs: 5,
        die: (m: string) => {
          throw new Error(m);
        },
      },
      0,
    );
  } finally {
    console.log = original;
  }
  return said.filter((l) => l.includes("WARN telegram 900"));
};

test("a thrown hand-over prints exactly one WARN, naming the failure", () =>
  withState(async (stateDir) => {
    const said = await runAndCapture(
      stateDir,
      paneDelivering(async () => {
        throw new Error("pane answered with EIO");
      }),
    );
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("hand-over failed");
    expect(said[0]).toContain("EIO");
  }));

test("a refused hand-over still prints its own single WARN", () =>
  withState(async (stateDir) => {
    const said = await runAndCapture(
      stateDir,
      paneDelivering(async () => ({ kind: "not-ready" })),
    );
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("was not handed over");
    // One refusal, one record: the cause `handOver` wrote, not a second line naming the same event in other words.
    const logged = readFileSync(join(stateDir, "telegram-replies.log"), "utf8")
      .split("\n")
      .filter((l) => l.includes("not handed over"));
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain("the lane did not take 77");
  }));

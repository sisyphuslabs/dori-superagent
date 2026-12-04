/**
 * Telegram's round trip end to end: a poll returns one owner message, the receiver hands it to the room's pane, and the
 * pane's answer is sent back into that same chat — in the topic it came from — and nowhere else. The HTTP client is a
 * recorder, so this pins the whole receiver (`runTelegramInbound`), not only the channel shape.
 */
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runTelegramInbound } from "../src/cli-telegram.ts";
import { type DoriConfig, defaultConfig } from "../src/config.ts";
import type { Http, HttpRequest, HttpResponse } from "../src/messenger/http.ts";
import { thisBootAtMs } from "../src/messenger/session-log.ts";
import type { ChosenRuntimes, Ran, Runner } from "../src/run.ts";

const OWNER = 7673226638;
const CHAT = -1001234567890;
const TOPIC = 12;
const ANSWER = "빌드는 node 22 로 올리면 다시 돈다. 로그의 ESM 경고는 원인이 아니다.";
const LEAD = "t99";
const CWD = "/Users/jib/.dori-superagent";

const ok = (body: unknown): HttpResponse => ({ status: 200, headers: {}, body: JSON.stringify(body) });

const withState = async (run: (stateDir: string) => Promise<void> | void): Promise<void> => {
  const dir = mkdtempSync(join(tmpdir(), "telegram-roundtrip-"));
  try {
    await run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const assistant = (text: string) =>
  `${JSON.stringify({ message: { role: "assistant", content: [{ type: "text", text }] } })}\n`;

const paneSession = (sessionsDir: string): string => {
  const id = "01234567-89ab-cdef-0123-456789abcdef";
  const dir = join(sessionsDir, "--Users-jib-.dori-superagent--");
  mkdirSync(join(dir, "session-holders", id), { recursive: true });
  const path = join(dir, `2026-12-04T06-21-20-145Z_${id}.jsonl`);
  writeFileSync(path, "");
  writeFileSync(
    join(dir, "session-holders", id, "4242.json"),
    JSON.stringify({ pid: 4242, bootAtMs: thisBootAtMs(), cwd: CWD }),
  );
  return path;
};

const config = (stateDir: string): DoriConfig => ({
  ...defaultConfig(stateDir),
  stateDir,
  runtime: "hc",
  leadPane: `hc:${LEAD}`,
  sessionsDir: join(stateDir, "sessions"),
  defaultCwd: CWD,
});

/**
 * The poll returns the given updates on its first pass and nothing after, so one receiver pass can end. Every
 * `sendMessage` is recorded, and the answer's send is the event a test can wait on.
 */
const recorder = (updates: readonly unknown[], onAnswer: (text: string) => void = () => {}) => {
  const seen: HttpRequest[] = [];
  let signalled: () => void = () => {};
  const answered = new Promise<void>((resolve) => {
    signalled = resolve;
  });
  const http: Http = async (req) => {
    seen.push(req);
    if (req.url.endsWith("/getUpdates")) {
      const polls = seen.filter((r) => r.url.endsWith("/getUpdates")).length;
      return ok({ ok: true, result: polls > 1 ? [] : [...updates] });
    }
    if (req.url.endsWith("/sendMessage")) {
      onAnswer(String((JSON.parse(String(req.body)) as { text?: string }).text ?? ""));
      signalled();
      return ok({ ok: true, result: { message_id: 78 } });
    }
    return ok({ ok: true, result: true });
  };
  const sends = () =>
    seen
      .filter((r) => r.url.endsWith("/sendMessage"))
      .map((r) => JSON.parse(String(r.body)) as Record<string, unknown>);
  return { http, answered, sends };
};

/** The pane: idle until it is handed a message, then it writes its answer and goes back to idle. */
const paneRuntime = (sessionLog: string, delivered: string[]) => {
  let reads = 0;
  let started = false;
  return {
    for: () => ({
      list: async () => {
        if (!started) return [{ ref: { runtime: "hc", id: LEAD }, status: "idle" }];
        reads += 1;
        return [{ ref: { runtime: "hc", id: LEAD }, status: reads <= 3 ? "working" : "idle" }];
      },
      deliver: async (_ref: unknown, text: string) => {
        delivered.push(text);
        writeFileSync(sessionLog, assistant(ANSWER));
        started = true;
        reads = 0;
        return { kind: "delivered" as const };
      },
      probe: async () => ({
        status: "idle" as const,
        shellInFront: false,
        foreground: [{ name: "omo", argv: ["omo"], pid: 4242 }],
        cwd: CWD,
      }),
      read: async () => "",
    }),
  } as unknown as ChosenRuntimes;
};

const telegramEnv = () => ({
  DORI_TELEGRAM_TOKEN: "t",
  DORI_TELEGRAM_OWNER_ID: String(OWNER),
  DORI_TELEGRAM_GROUP_ID: String(CHAT),
  DORI_TELEGRAM_TOPIC_ID: String(TOPIC),
});

const noRunner: Runner = async (): Promise<Ran> => ({ code: 0, out: "", err: "" });

test("텔레그램: a polled message reaches the pane, and the answer lands in that chat's topic, once", () =>
  withState(async (stateDir) => {
    const sessionLog = paneSession(join(stateDir, "sessions"));
    const delivered: string[] = [];
    const sent: string[] = [];
    const { http, sends } = recorder(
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
    const env = telegramEnv();
    let settle: () => void = () => {};
    const finished = new Promise<void>((resolve) => {
      settle = resolve;
    });
    void runTelegramInbound(
      {
        config: config(stateDir),
        http,
        clock: {
          now: () => Date.now(),
          sleep: async (ms) => {
            await Bun.sleep(Math.min(ms, 5));
          },
        },
        run: noRunner,
        env,
        rts: paneRuntime(sessionLog, delivered),
        pollMs: 5,
        die: (m: string) => {
          throw new Error(m);
        },
      },
      0,
    ).then(settle);
    await Promise.race([finished, Bun.sleep(10_000)]);

    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toContain(`채팅=${CHAT}`);
    expect(delivered[0]).toContain("msg=77");
    expect(sent).toEqual([ANSWER]);
    expect(sends()).toHaveLength(1);
    expect(sends()[0]).toMatchObject({ chat_id: CHAT, message_thread_id: TOPIC, text: ANSWER });
  }));

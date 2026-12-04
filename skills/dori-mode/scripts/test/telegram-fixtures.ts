/**
 * Fixtures shared by the telegram receiver tests: the owner's chat in a forum topic, the pane that answers in its log,
 * and a poll that returns the given updates once. The real chat id, topic and owner are constants because the answer
 * must go back to that exact room.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type DoriConfig, defaultConfig } from "../src/config.ts";
import type { Http, HttpRequest, HttpResponse } from "../src/messenger/http.ts";
import { thisBootAtMs } from "../src/messenger/session-log.ts";
import type { ChosenRuntimes, Ran, Runner } from "../src/run.ts";

export const OWNER = 7673226638;
export const CHAT = -1001234567890;
export const TOPIC = 12;
export const LEAD = "t99";
export const CWD = "/Users/jib/.dori-superagent";

const ok = (body: unknown): HttpResponse => ({ status: 200, headers: {}, body: JSON.stringify(body) });

export const withState = async (run: (stateDir: string) => Promise<void> | void): Promise<void> => {
  const dir = mkdtempSync(join(tmpdir(), "telegram-receiver-"));
  try {
    await run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const assistant = (text: string) =>
  `${JSON.stringify({ message: { role: "assistant", content: [{ type: "text", text }] } })}\n`;

export const paneSession = (sessionsDir: string): string => {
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

export const config = (stateDir: string): DoriConfig => ({
  ...defaultConfig(stateDir),
  stateDir,
  runtime: "hc",
  leadPane: `hc:${LEAD}`,
  sessionsDir: join(stateDir, "sessions"),
  defaultCwd: CWD,
});

export const telegramEnv = () => ({
  DORI_TELEGRAM_TOKEN: "t",
  DORI_TELEGRAM_OWNER_ID: String(OWNER),
  DORI_TELEGRAM_GROUP_ID: String(CHAT),
  DORI_TELEGRAM_TOPIC_ID: String(TOPIC),
});

export const recorder = (updates: readonly unknown[], onAnswer: (text: string) => void = () => {}) => {
  const seen: HttpRequest[] = [];
  const http: Http = async (req) => {
    seen.push(req);
    if (req.url.endsWith("/getUpdates")) {
      const polls = seen.filter((r) => r.url.endsWith("/getUpdates")).length;
      return ok({ ok: true, result: polls > 1 ? [] : [...updates] });
    }
    if (req.url.endsWith("/sendMessage")) {
      onAnswer(String((JSON.parse(String(req.body)) as { text?: string }).text ?? ""));
      return ok({ ok: true, result: { message_id: 78 } });
    }
    return ok({ ok: true, result: true });
  };
  const sends = () =>
    seen
      .filter((r) => r.url.endsWith("/sendMessage"))
      .map((r) => JSON.parse(String(r.body)) as Record<string, unknown>);
  return { http, sends };
};

export const paneRuntime = (sessionLog: string, delivered: string[]) => {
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
        writeFileSync(sessionLog, assistant("답"));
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

export const noRunner: Runner = async (): Promise<Ran> => ({ code: 0, out: "", err: "" });

export const clock = { now: () => Date.now(), sleep: async (ms: number) => await Bun.sleep(Math.min(ms, 5)) };

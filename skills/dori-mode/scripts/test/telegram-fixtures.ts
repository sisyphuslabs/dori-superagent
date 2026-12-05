/**
 * Fixtures shared by the telegram receiver tests: the owner's chat in a forum topic, the pane that answers in its log,
 * and a poll that returns the given updates once. The real chat id, topic and owner are constants because the answer
 * must go back to that exact room.
 */
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type DoriConfig, defaultConfig } from "../src/config.ts";
import type { Http, HttpRequest, HttpResponse } from "../src/messenger/http.ts";
import { thisBootAtMs } from "../src/messenger/session-log.ts";
import type { ChosenRuntimes, Ran, Runner } from "../src/run.ts";

// Synthetic: nothing in the receiver needs a real Telegram account id, and a real one is personal data in a repo.
export const OWNER = 1001;
export const CHAT = -1001234567890;
export const TOPIC = 12;
export const LEAD = "t99";
// A path that looks like a session cwd without naming anyone's home directory.
export const CWD = "/tmp/dori-test-workspace";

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

/** The answer the pane writes into its log, so the tests assert against one value. */
export const ANSWER = "답";

export const paneSession = (sessionsDir: string): string => {
  const id = "01234567-89ab-cdef-0123-456789abcdef";
  // The session directory is CWD with separators and dots flattened, the way omo names it.
  const dir = join(sessionsDir, `--${CWD.replaceAll("/", "-").replace(/^-|-$/g, "")}--`.replaceAll(".", "-"));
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
  let signalled: () => void = () => {};
  // The answer's own send is the event a round-trip test waits on: the receiver does not settle in one-shot mode, and a
  // receiver that dies before answering must fail the test rather than let it assert on empty lists.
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
        // Appended, as a real session log grows: overwriting would erase an earlier turn's lines and make any test that
        // seeds the log meaningless.
        appendFileSync(sessionLog, assistant(ANSWER));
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

/** A test's own budget. A receiver that stalls without throwing would otherwise hang until Bun's default timeout. */
export const TEST_TIMEOUT_MS = 10_000;

/**
 * Resolves when the pane is handed a prompt, from the pane's own `deliver` callback rather than a poll: an event, so a
 * receiver that stops without throwing fails the test on its timeout instead of hanging the file.
 */
export const handOver = (delivered: string[]): Promise<string> =>
  new Promise((resolve, reject) => {
    if (delivered.length > 0) return resolve(delivered[delivered.length - 1] as string);
    const timer = setTimeout(
      () => reject(new Error("timed out waiting for the pane to be handed a message")),
      TEST_TIMEOUT_MS,
    );
    const tick = (): void => {
      if (delivered.length > 0) {
        clearTimeout(timer);
        resolve(delivered[delivered.length - 1] as string);
      } else setTimeout(tick, 5);
    };
    tick();
  });

/** A run's own rejection fails the test: a receiver that cannot start must not read as "nothing happened". */
export const crashFails = (): { finished: Promise<void>; settle: (e?: unknown) => void } => {
  let settle: (e?: unknown) => void = () => {};
  const finished = new Promise<void>((_resolve, reject) => {
    settle = (e?: unknown) => {
      if (e !== undefined) reject(e);
    };
  });
  return { finished, settle };
};

/** Resolves once the poll offset is saved past the first update: proof the receiver ran at all. */
export const offsetSaved = (stateDir: string): Promise<void> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("timed out waiting for the poll offset to be saved")),
      TEST_TIMEOUT_MS,
    );
    const tick = (): void => {
      try {
        // The store keeps a bare integer, not JSON.
        if (Number(readFileSync(join(stateDir, "telegram-offset"), "utf8").trim()) > 0) {
          clearTimeout(timer);
          resolve();
          return;
        }
      } catch {
        // Not written yet.
      }
      setTimeout(tick, 2);
    };
    tick();
  });

/** Resolves on the first answer posted to the room. */
export const posted = (sent: string[]): Promise<void> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out waiting for the answer to be posted")), TEST_TIMEOUT_MS);
    const tick = (): void => {
      if (sent.length > 0) {
        clearTimeout(timer);
        resolve();
      } else setTimeout(tick, 2);
    };
    tick();
  });

/**
 * A clock whose `now()` moves forward on every read, and whose `sleep` advances it by the full amount at once. `drain`
 * compares `now()` against its budget, so this reaches the timeout branch in a few reads instead of twenty real minutes.
 */
export const advancingClock = (stepMs = 1_000) => {
  let now = 0;
  return {
    now: () => {
      now += stepMs;
      return now;
    },
    sleep: async (ms: number) => {
      now += ms;
    },
  };
};

/**
 * Only the owner's messages are requests. Another bot's post that reached the pane would be answered, that answer would be
 * received again, and two bots would answer each other forever (2026-11-17 상디). A bot's words are still logged, so the
 * lead can read the room without the pane answering it.
 */
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runSlackInbound } from "../src/cli-slack.ts";
import { ownerFrom } from "../src/messenger/slack-identity.ts";
import { type DoriConfig, defaultConfig } from "../src/config.ts";
import type { Http, HttpRequest, HttpResponse } from "../src/messenger/http.ts";
import { thisBootAtMs } from "../src/messenger/session-log.ts";
import { ThreadLedger } from "../src/messenger/thread-ledger.ts";
import type { ChosenRuntimes, Ran, Runner } from "../src/run.ts";

const ok = (body: unknown): HttpResponse => ({ status: 200, headers: {}, body: JSON.stringify(body) });
const CWD = "/Users/jib/.dori-superagent";
const LEAD = "t99";
const CHANNEL = "C1";
const OWNER = "U0OWNER01";

const withState = async (run: (stateDir: string) => Promise<void> | void): Promise<void> => {
  const dir = mkdtempSync(join(tmpdir(), "slack-sender-"));
  try {
    await run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const config = (stateDir: string): DoriConfig => ({
  ...defaultConfig(stateDir),
  stateDir,
  runtime: "hc",
  leadPane: `hc:${LEAD}`,
  sessionsDir: join(stateDir, "sessions"),
  defaultCwd: CWD,
});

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

const paneAccepts = (delivered: string[]) =>
  ({
    for: () => ({
      list: async () => [{ ref: { runtime: "hc", id: LEAD }, status: "idle" as const }],
      deliver: async (_ref: unknown, text: string) => {
        delivered.push(text);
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
  }) as unknown as ChosenRuntimes;

const noRunner: Runner = async (): Promise<Ran> => ({ code: 0, out: "", err: "" });

const runWith = async (stateDir: string, reply: Record<string, unknown>, ownerId: string | undefined) => {
  paneSession(join(stateDir, "sessions"));
  let polls = 0;
  const http: Http = async (req: HttpRequest) => {
    const method = req.url.split("/").pop() ?? "";
    if (method === "auth.test") return ok({ ok: true, user_id: "U_BOT" });
    if (method === "bots.info") return ok({ ok: true, bot: { app_id: "A" } });
    if (method === "subscriptions.thread.getView") {
      polls += 1;
      if (polls > 1) return ok({ ok: true, threads: [] });
      return ok({ ok: true, threads: [{ root_msg: { channel: CHANNEL }, unread_replies: [reply] }] });
    }
    return ok({ ok: true, messages: [] });
  };
  const delivered: string[] = [];
  const logged: string[] = [];
  let stopWatcher: () => void = () => {};
  const until = new Promise<void>((resolve) => {
    stopWatcher = resolve;
  });
  let waits = 0;
  await runSlackInbound(
    {
      config: config(stateDir),
      auth: { token: "t" },
      clock: {
        now: () => Date.now(),
        sleep: async (ms: number) => {
          if (ms >= 60_000) {
            if (++waits > 2) stopWatcher();
            return;
          }
          await Bun.sleep(Math.min(ms, 2));
        },
      },
      run: noRunner,
      http,
      ledger: new ThreadLedger(join(stateDir, "slack-threads.json")),
      rts: paneAccepts(delivered),
      pollMs: 2,
      until,
      ownerGate: ownerFrom(ownerId),
      log: (line) => logged.push(line),
      print: () => {},
      env: {},
      die: (m: string) => {
        throw new Error(m);
      },
    },
    1,
  ).catch((e: unknown) => {
    if (e !== undefined) throw e;
  });
  return { delivered, logged };
};

test("another bot's post is logged, never handed to the pane", () =>
  withState(async (stateDir) => {
    const { delivered, logged } = await runWith(
      stateDir,
      { ts: "100.2", thread_ts: "100.1", user: "U_KUMA", bot_id: "B_KUMA", text: "나도 답할게" },
      OWNER,
    );
    expect(logged.join("\n")).toContain("100.2");
    expect(delivered).toEqual([]);
  }));

test("another person's post is logged, never handed to the pane", () =>
  withState(async (stateDir) => {
    const { delivered, logged } = await runWith(
      stateDir,
      { ts: "100.3", thread_ts: "100.1", user: "U_SOMEONE", text: "옆 사람 글" },
      OWNER,
    );
    expect(logged.join("\n")).toContain("100.3");
    expect(delivered).toEqual([]);
  }));

test("the owner's own post is handed to the pane", () =>
  withState(async (stateDir) => {
    const { delivered } = await runWith(
      stateDir,
      { ts: "100.4", thread_ts: "100.1", user: OWNER, text: "빌드 다시 돌려봐" },
      OWNER,
    );
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toContain("msg=100.4");
  }));

// An unset owner id is an ordinary first-run state, and it must not open the bot loop: a bot's post is still held back,
// because that post is the door the loop comes through. A person's post is still taken, so the receiver is usable before
// the id is configured.
test("with no owner id set, another bot's post is never handed over either", () =>
  withState(async (stateDir) => {
    const { delivered, logged } = await runWith(
      stateDir,
      { ts: "100.5", thread_ts: "100.1", user: "U_KUMA", bot_id: "B_KUMA", text: "나도 답할게" },
      undefined,
    );
    expect(logged.join("\n")).toContain("100.5");
    expect(delivered).toEqual([]);
  }));

test("with no owner id set, even a person's post is not handed over", () =>
  withState(async (stateDir) => {
    const { delivered } = await runWith(
      stateDir,
      { ts: "100.6", thread_ts: "100.1", user: "U_SOMEONE", text: "빌드 다시 돌려봐" },
      undefined,
    );
    expect(delivered).toEqual([]);
  }));

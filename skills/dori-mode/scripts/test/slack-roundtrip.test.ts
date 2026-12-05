/**
 * Slack's round trip: the poll reports a threaded question, the receiver offers it to the room's pane, and the pane's
 * answer is posted back into that channel's thread — once, and nowhere else.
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

const SELF_USER = "U_BOT";
const CHANNEL = "C_OWNER";
const ROOT_TS = "100.1";
const REPLY_TS = "100.2";
const ANSWER = "빌드는 node 22 로 올리면 다시 돈다. 로그의 ESM 경고는 원인이 아니다.";
const LEAD = "t99";
const CWD = "/Users/jib/.dori-superagent";

const ok = (body: unknown): HttpResponse => ({ status: 200, headers: {}, body: JSON.stringify(body) });

const withState = async (run: (stateDir: string) => Promise<void> | void): Promise<void> => {
  const dir = mkdtempSync(join(tmpdir(), "slack-roundtrip-"));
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
 * Slack's Web API as a recorder: identity, then one threaded reply from the owner in the first poll and nothing after,
 * and every post recorded. The answer's post is the event the test waits on.
 */
const recorder = () => {
  const seen: HttpRequest[] = [];
  let polls = 0;
  let signalled: () => void = () => {};
  const answered = new Promise<void>((resolve) => {
    signalled = resolve;
  });
  const http: Http = async (req) => {
    seen.push(req);
    const method = req.url.split("/").pop() ?? "";
    if (method === "auth.test") return ok({ ok: true, user_id: SELF_USER, bot_id: "B_SELF" });
    if (method === "bots.info") return ok({ ok: true, bot: { app_id: "A_SELF" } });
    if (method === "subscriptions.thread.getView") {
      polls += 1;
      if (polls > 1) return ok({ ok: true, threads: [] });
      return ok({
        ok: true,
        threads: [
          {
            root_msg: { channel: CHANNEL },
            unread_replies: [{ ts: REPLY_TS, thread_ts: ROOT_TS, user: "U0OWNER01", text: "빌드 다시 돌려봐" }],
          },
        ],
      });
    }
    if (method === "chat.postMessage") {
      signalled();
      return ok({ ok: true, channel: CHANNEL, ts: "100.9" });
    }
    if (method === "client.counts") return ok({ ok: true });
    return ok({ ok: true, messages: [] });
  };
  const posts = () =>
    seen
      .filter((r) => r.url.endsWith("chat.postMessage"))
      .map((r) => JSON.parse(String(r.body)) as Record<string, unknown>);
  return { http, answered, posts };
};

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

const noRunner: Runner = async (): Promise<Ran> => ({ code: 0, out: "", err: "" });

test("슬랙: a threaded question reaches the pane, and the answer lands in that thread, once", () =>
  withState(async (stateDir) => {
    const sessionLog = paneSession(join(stateDir, "sessions"));
    const delivered: string[] = [];
    const { http, answered, posts } = recorder();
    const run = runSlackInbound(
      {
        config: config(stateDir),
        auth: { token: "t" },
        clock: {
          now: () => Date.now(),
          sleep: async (ms) => {
            await Bun.sleep(Math.min(ms, 5));
          },
        },
        run: noRunner,
        http,
        ledger: new ThreadLedger(join(stateDir, "slack-threads.json")),
        rts: paneRuntime(sessionLog, delivered),
        pollMs: 5,
        ownerGate: ownerFrom("U0OWNER01"),
        env: {},
        die: (m: string) => {
          throw new Error(m);
        },
      },
      0,
    );
    await Promise.race([answered, run.then(() => Promise.reject(new Error("the receiver stopped before answering")))]);

    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toContain(`채널=${CHANNEL}`);
    expect(delivered[0]).toContain(`msg=${REPLY_TS}`);
    expect(posts()).toHaveLength(1);
    expect(posts()[0]).toMatchObject({ channel: CHANNEL, thread_ts: ROOT_TS, text: ANSWER });
  }));

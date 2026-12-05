/**
 * Two failures the lead review named, fixed at the receiver: a pending entry the loop can never answer must not hold up
 * the questions behind it, and a reply already handled must not be handed over again because a ledger file was lost.
 *
 * Neither test waits out a real deadline. The first ends the run through the one-shot bound and asserts the later
 * question was answered; the second clears the ledger between two polls of one `pollSlackInbound` and asserts the answer
 * set did not come back.
 */
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runSlackInbound } from "../src/cli-slack.ts";
import { type DoriConfig, defaultConfig } from "../src/config.ts";
import type { Http, HttpRequest, HttpResponse } from "../src/messenger/http.ts";
import { thisBootAtMs } from "../src/messenger/session-log.ts";
import { pollSlackInbound } from "../src/messenger/slack-inbound.ts";
import { ownerFrom } from "../src/messenger/slack-identity.ts";
import { Slack } from "../src/messenger/slack.ts";
import { ThreadLedger } from "../src/messenger/thread-ledger.ts";
import type { ChosenRuntimes, Ran, Runner } from "../src/run.ts";
import { fakeClock } from "./fakes.ts";

const ok = (body: unknown): HttpResponse => ({ status: 200, headers: {}, body: JSON.stringify(body) });
const CWD = "/Users/jib/.dori-superagent";
const LEAD = "t99";
const CHANNEL = "C1";
const SELF = "U_BOT";
const OWNER = "U0OWNER01";
const DEAD_TS = "100.2";
const LATE_TS = "100.3";

const withState = async (run: (stateDir: string) => Promise<void> | void): Promise<void> => {
  const dir = mkdtempSync(join(tmpdir(), "slack-dead-entry-"));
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

/** The pane answers only the message it is asked about: the answer text carries the id it was handed. */
const answeringPane = (sessionLog: string, delivered: string[]) => {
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
        const id = /msg=(\S+)/.exec(text)?.[1] ?? "?";
        writeFileSync(
          sessionLog,
          `${JSON.stringify({ message: { role: "assistant", content: [{ type: "text", text: `답 ${id}` }] } })}\n`,
        );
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

test("a dead pending entry does not hold up the question behind it", () =>
  withState(async (stateDir) => {
    const sessionLog = paneSession(join(stateDir, "sessions"));
    // An entry from an earlier run whose log is shorter than its offset: `lastAnswer` can never reach past it, so without
    // the prune this batch spins the whole MAX_WAIT_MS and the question polled in this run is never answered.
    writeFileSync(
      join(stateDir, "slack-reply-pending.json"),
      JSON.stringify([
        {
          channel: CHANNEL,
          messageId: DEAD_TS,
          sessionPath: sessionLog,
          offset: 9_999,
          author: "지브",
          text: "옛 질문",
        },
      ]),
    );
    const delivered: string[] = [];
    const posts: Record<string, unknown>[] = [];
    let polls = 0;
    const http: Http = async (req: HttpRequest): Promise<HttpResponse> => {
      const method = req.url.split("/").pop() ?? "";
      if (method === "auth.test") return ok({ ok: true, user_id: SELF, bot_id: "B_SELF" });
      if (method === "bots.info") return ok({ ok: true, bot: { app_id: "A_SELF" } });
      if (method === "subscriptions.thread.getView") {
        polls += 1;
        if (polls > 1) return ok({ ok: true, threads: [] });
        return ok({
          ok: true,
          threads: [
            {
              root_msg: { channel: CHANNEL },
              unread_replies: [{ ts: LATE_TS, thread_ts: "100.1", user: OWNER, text: "새 질문" }],
            },
          ],
        });
      }
      if (method === "chat.postMessage") {
        posts.push(JSON.parse(String(req.body)) as Record<string, unknown>);
        return ok({ ok: true, channel: CHANNEL, ts: "100.9" });
      }
      if (method === "client.counts") return ok({ ok: true });
      return ok({ ok: true, messages: [] });
    };
    await runSlackInbound(
      {
        config: config(stateDir),
        auth: { token: "t" },
        clock: { now: () => Date.now(), sleep: async (ms) => await Bun.sleep(Math.min(ms, 5)) },
        run: noRunner,
        http,
        ledger: new ThreadLedger(join(stateDir, "slack-threads.json")),
        rts: answeringPane(sessionLog, delivered),
        pollMs: 5,
        ownerGate: ownerFrom(OWNER),
        env: {},
        die: (m: string) => {
          throw new Error(m);
        },
      },
      0,
    );

    // The whole run finished inside the one-shot bound: the dead entry did not spend the reply loop's twenty minutes.
    expect(delivered.some((t) => t.includes(`msg=${LATE_TS}`))).toBe(true);
    expect(posts.some((p) => String(p["text"]).includes(LATE_TS))).toBe(true);
    expect(readFileSync(join(stateDir, "slack-replies.log"), "utf8")).toContain(
      `dropped a pending answer for ${DEAD_TS}`,
    );
    expect(delivered.some((t) => t.includes(`msg=${DEAD_TS}`))).toBe(false);
  }));

test("a thread reply already handled is not handed over again after the ledger is reset", async () => {
  const dir = mkdtempSync(join(tmpdir(), "slack-ledger-reset-"));
  try {
    const ledgerFile = join(dir, "slack-threads.json");
    const ledger = new ThreadLedger(ledgerFile);
    const http: Http = async (req: HttpRequest): Promise<HttpResponse> => {
      const method = req.url.split("/").pop() ?? "";
      if (method === "subscriptions.thread.getView") return ok({ ok: true, threads: [] });
      if (method === "client.counts") return ok({ ok: true, channels: [], ims: [], mpims: [] });
      if (method === "conversations.replies")
        return ok({
          ok: true,
          messages: [{ ts: DEAD_TS, thread_ts: "100.1", user: OWNER, text: "이미 답한 질문" }],
        });
      return ok({ ok: true });
    };
    const slack = new Slack(http, fakeClock(0), { token: "xoxp-t" }, "https://slack.test/api", ledger);
    // The ledger knows the thread but sits behind the reply, as a rebuilt ledger does: it names the thread, it just does
    // not know this reply was answered.
    await ledger.record(CHANNEL, "100.1", "100.0");

    const handled = new Set<string>();
    const first = await pollSlackInbound(slack, ledger, { selfUserId: SELF, handled });
    expect(first.map((i) => i.ts)).toEqual([DEAD_TS]);
    for (const i of first) handled.add(`${i.channel}:${i.ts}`);

    // The ledger was reset and rebuilt without the advance this pass made: it still names the thread, it just no longer
    // knows this reply was answered. Only the handled set does, so the own-thread path must consult it.
    const resetLedger = (): void => {
      writeFileSync(ledgerFile, JSON.stringify([{ channel: CHANNEL, rootTs: "100.1", seenTs: "100.0" }]));
    };
    resetLedger();
    const second = await pollSlackInbound(slack, new ThreadLedger(ledgerFile), { selfUserId: SELF, handled });
    expect(second).toEqual([]);

    // Without the handled set the same reset ledger hands the reply over again: the guard is what stops it, not the file.
    resetLedger();
    const withoutHandled = await pollSlackInbound(slack, new ThreadLedger(ledgerFile), { selfUserId: SELF });
    expect(withoutHandled.map((i) => i.ts)).toEqual([DEAD_TS]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * The router tag on an INBOUND line is a classification of the text, and it is not free: `routerOptionsFromEnv` reads
 * env and `routeTag` runs the router's regexes over the whole message. A post the owner gate refuses is never handed
 * over, so its tag is computed and thrown away — every pass, for every other bot's and other people's post in the room
 * (2026-12-05, PR #19 review LOW). The tag is built only after the gate lets the message through, and this pins that a
 * refused post costs the router no call at all.
 */
import { expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runSlackInbound } from "../src/cli-slack.ts";
import { ownerFrom } from "../src/messenger/slack-identity.ts";
import { type DoriConfig, defaultConfig } from "../src/config.ts";
import type { Http, HttpRequest, HttpResponse } from "../src/messenger/http.ts";
import { thisBootAtMs } from "../src/messenger/session-log.ts";
import { ThreadLedger } from "../src/messenger/thread-ledger.ts";
import * as router from "../src/router.ts";
import type { ChosenRuntimes, Ran, Runner } from "../src/run.ts";

const ok = (body: unknown): HttpResponse => ({ status: 200, headers: {}, body: JSON.stringify(body) });
const CWD = "/Users/jib/.dori-superagent";
const LEAD = "t99";
const CHANNEL = "C1";
const OWNER = "U0OWNER01";

const withState = async (run: (stateDir: string) => Promise<void> | void): Promise<void> => {
  const dir = mkdtempSync(join(tmpdir(), "slack-router-tag-"));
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

/** One refused post (another bot's) and one the owner sent, in the same pass. */
const runBoth = async (stateDir: string) => {
  paneSession(join(stateDir, "sessions"));
  let polls = 0;
  const http: Http = async (req: HttpRequest) => {
    const method = req.url.split("/").pop() ?? "";
    if (method === "auth.test") return ok({ ok: true, user_id: "U_BOT" });
    if (method === "bots.info") return ok({ ok: true, bot: { app_id: "A" } });
    if (method === "subscriptions.thread.getView") {
      polls += 1;
      if (polls > 1) return ok({ ok: true, threads: [] });
      return ok({
        ok: true,
        threads: [
          {
            root_msg: { channel: CHANNEL },
            unread_replies: [
              { ts: "100.2", thread_ts: "100.1", user: "U_KUMA", bot_id: "B_KUMA", text: "나도 답할게" },
              { ts: "100.3", thread_ts: "100.1", user: OWNER, text: "빌드 다시 돌려봐" },
            ],
          },
        ],
      });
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
      ownerGate: ownerFrom(OWNER),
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

test("a post the gate refuses is logged without spending a router call", () =>
  withState(async (stateDir) => {
    const real = router.routeTag;
    let calls = 0;
    const spy = spyOn(router, "routeTag").mockImplementation((msg, opts) => {
      calls += 1;
      return real(msg, opts);
    });
    let logged: string[];
    try {
      ({ logged } = await runBoth(stateDir));
    } finally {
      spy.mockRestore();
    }
    const refused = logged.find((l) => l.includes("100.2"));
    const passed = logged.find((l) => l.includes("100.3"));
    // Both were logged — the room stays readable — but only the one handed over was classified.
    expect(refused).toBeDefined();
    expect(passed).toBeDefined();
    expect(calls).toBe(1);
    expect(refused).not.toContain("route=");
    expect(passed).toContain(" route=coding:lane");
  }));

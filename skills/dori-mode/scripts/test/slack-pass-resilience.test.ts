/**
 * A watcher that a single thrown poll ends is worse than one that misses a message: nothing arrives until someone
 * re-arms the monitor by hand. Only the identity check is a hard failure; every later pass is logged and retried.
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

const withState = async (run: (stateDir: string) => Promise<void> | void): Promise<void> => {
  const dir = mkdtempSync(join(tmpdir(), "slack-pass-"));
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

const acceptingPane = (delivered: string[]) => {
  let reads = 0;
  return {
    for: () => ({
      list: async () => [{ ref: { runtime: "hc", id: LEAD }, status: "idle" as const }],
      deliver: async (_ref: unknown, text: string) => {
        delivered.push(text);
        reads = 0;
        return { kind: "delivered" as const };
      },
      probe: async () => ({
        status: (reads++ <= 2 ? "working" : "idle") as "working" | "idle",
        shellInFront: false,
        foreground: [{ name: "omo", argv: ["omo"], pid: 4242 }],
        cwd: CWD,
      }),
      read: async () => "",
    }),
  } as unknown as ChosenRuntimes;
};

const noRunner: Runner = async (): Promise<Ran> => ({ code: 0, out: "", err: "" });

test("a poll that throws is logged, and the watcher keeps polling", () =>
  withState(async (stateDir) => {
    paneSession(join(stateDir, "sessions"));
    const delivered: string[] = [];
    let polls = 0;
    let threw = false;
    const http: Http = async (req: HttpRequest) => {
      const method = req.url.split("/").pop() ?? "";
      if (method === "auth.test") return ok({ ok: true, user_id: "U_BOT" });
      if (method === "bots.info") return ok({ ok: true, bot: { app_id: "A" } });
      if (method === "subscriptions.thread.getView") {
        polls += 1;
        if (polls === 1) {
          threw = true;
          throw new Error("socket hang up");
        }
        if (polls > 2) return ok({ ok: true, threads: [] });
        return ok({
          ok: true,
          threads: [
            {
              root_msg: { channel: CHANNEL },
              unread_replies: [{ ts: "100.2", thread_ts: "100.1", user: "U0OWNER01", text: "빌드 다시 돌려봐" }],
            },
          ],
        });
      }
      return ok({ ok: true, messages: [] });
    };
    const logged: string[] = [];
    const printed: string[] = [];
    // The watcher is meant to run forever, so the test ends it through the `until` hook: the loop races its wait between
    // passes against that promise, breaks out, and `replies.stop()` runs in the finally.
    let stopWatcher: () => void = () => {};
    const until = new Promise<void>((resolve) => {
      stopWatcher = resolve;
    });
    let waits = 0;
    const running = runSlackInbound(
      {
        config: config(stateDir),
        auth: { token: "t" },
        clock: {
          now: () => Date.now(),
          sleep: async (ms: number) => {
            if (ms >= 60_000) {
              if (++waits > 3) stopWatcher();
              return;
            }
            await Bun.sleep(Math.min(ms, 2));
          },
        },
        run: noRunner,
        http,
        ledger: new ThreadLedger(join(stateDir, "slack-threads.json")),
        rts: acceptingPane(delivered),
        pollMs: 2,
        until,
        log: (line) => logged.push(line),
        print: (line) => printed.push(line),
        ownerGate: ownerFrom("U0OWNER01"),
        env: {},
        die: (m: string) => {
          throw new Error(m);
        },
      },
      1,
    ).catch((e: unknown) => {
      if (e !== undefined) throw e;
    });
    await running;
    expect(waits).toBeGreaterThan(1);

    expect(threw).toBe(true);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toContain("msg=100.2");
    // The handed-over message is answered by the reply loop, so it goes to the room's log, never to the monitor's stdout.
    expect(logged.join("\n")).toContain("100.2");
    expect(printed.join("\n")).not.toContain("100.2");
  }));

/**
 * A receiver that keeps running without an owner id must log its warning once, not once per poll: at the default minute
 * interval a per-poll warning would bury the log within an hour. The gate is resolved before the first poll, so this
 * drives several passes and counts the lines.
 */
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runSlackInbound } from "../src/cli-slack.ts";
import { type DoriConfig, defaultConfig } from "../src/config.ts";
import type { Http, HttpRequest, HttpResponse } from "../src/messenger/http.ts";
import { ownerFrom } from "../src/messenger/slack-identity.ts";
import { thisBootAtMs } from "../src/messenger/session-log.ts";
import { ThreadLedger } from "../src/messenger/thread-ledger.ts";
import type { ChosenRuntimes, Ran, Runner } from "../src/run.ts";

const ok = (body: unknown): HttpResponse => ({ status: 200, headers: {}, body: JSON.stringify(body) });
const CWD = "/tmp/dori-test-workspace";

const withState = async (run: (stateDir: string) => Promise<void> | void): Promise<void> => {
  const dir = mkdtempSync(join(tmpdir(), "slack-warn-once-"));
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
  leadPane: "hc:t99",
  sessionsDir: join(stateDir, "sessions"),
  defaultCwd: CWD,
});

const paneSession = (sessionsDir: string): string => {
  const id = "01234567-89ab-cdef-0123-456789abcdef";
  const dir = join(sessionsDir, "--tmp-dori-test-workspace--");
  mkdirSync(join(dir, "session-holders", id), { recursive: true });
  const path = join(dir, `2026-12-04T06-21-20-145Z_${id}.jsonl`);
  writeFileSync(path, "");
  writeFileSync(
    join(dir, "session-holders", id, "4242.json"),
    JSON.stringify({ pid: 4242, bootAtMs: thisBootAtMs(), cwd: CWD }),
  );
  return path;
};

const quietPane = {
  for: () => ({
    list: async () => [{ ref: { runtime: "hc", id: "t99" }, status: "idle" as const }],
    deliver: async () => ({ kind: "delivered" as const }),
    probe: async () => ({
      status: "idle" as const,
      shellInFront: false,
      foreground: [{ name: "omo", argv: ["omo"], pid: 4242 }],
      cwd: CWD,
    }),
    read: async () => "",
  }),
} as unknown as ChosenRuntimes;

const noRunner: Runner = async (): Promise<Ran> => ({ code: 0, out: "", err: "" });

test("an unset owner id warns once across several polls, not once per poll", () =>
  withState(async (stateDir) => {
    paneSession(join(stateDir, "sessions"));
    let polls = 0;
    const http: Http = async (req: HttpRequest) => {
      const method = req.url.split("/").pop() ?? "";
      if (method === "auth.test") return ok({ ok: true, user_id: "U_BOT" });
      if (method === "bots.info") return ok({ ok: true, bot: { app_id: "A" } });
      if (method === "subscriptions.thread.getView") {
        polls += 1;
        return ok({
          ok: true,
          threads: [
            {
              root_msg: { channel: "C1" },
              unread_replies: [{ ts: `100.${polls}`, thread_ts: "100.1", user: "U_SOMEONE", text: "옆 사람 글" }],
            },
          ],
        });
      }
      return ok({ ok: true, messages: [] });
    };

    const said: string[] = [];
    const original = console.log;
    console.log = (line: string) => said.push(String(line));
    let stopWatcher: () => void = () => {};
    const until = new Promise<void>((resolve) => {
      stopWatcher = resolve;
    });
    let waits = 0;
    try {
      await runSlackInbound(
        {
          config: config(stateDir),
          auth: { token: "t" },
          clock: {
            now: () => Date.now(),
            sleep: async (ms: number) => {
              if (ms >= 60_000) {
                if (++waits > 3) stopWatcher();
                await Bun.sleep(2);
                return;
              }
              await Bun.sleep(Math.min(ms, 2));
            },
          },
          run: noRunner,
          http,
          ledger: new ThreadLedger(join(stateDir, "slack-threads.json")),
          rts: quietPane,
          pollMs: 2,
          until,
          ownerGate: ownerFrom(undefined),
          log: () => {},
          print: () => {},
          env: {},
          die: (m: string) => {
            throw new Error(m);
          },
        },
        1,
      );
    } finally {
      console.log = original;
    }

    expect(polls).toBeGreaterThan(1);
    expect(said.filter((l) => l.includes("DORI_SLACK_OWNER_ID"))).toHaveLength(1);
  }));

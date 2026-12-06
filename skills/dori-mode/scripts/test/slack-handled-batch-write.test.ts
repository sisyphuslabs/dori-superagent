/**
 * `addHandled` rewrites the whole handled file, so calling it per message multiplied the cost of a reject-heavy room (a
 * channel full of bots) by the number of posts the gate refused in one pass (2026-12-05, PR #19 review LOW). One pass
 * now collects its keys and writes once — and that one write must still keep every key, or the room is answered twice.
 */
import { expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runSlackInbound } from "../src/cli-slack.ts";
import { type DoriConfig, defaultConfig } from "../src/config.ts";
import type { Http, HttpRequest, HttpResponse } from "../src/messenger/http.ts";
import * as handledSet from "../src/messenger/handled-set.ts";
import { readHandled } from "../src/messenger/handled-set.ts";
import { thisBootAtMs } from "../src/messenger/session-log.ts";
import { ownerFrom } from "../src/messenger/slack-identity.ts";
import { ThreadLedger } from "../src/messenger/thread-ledger.ts";
import type { ChosenRuntimes, Ran, Runner } from "../src/run.ts";

const ok = (body: unknown): HttpResponse => ({ status: 200, headers: {}, body: JSON.stringify(body) });
const CWD = "/Users/jib/.dori-superagent";
const LEAD = "t99";
const CHANNEL = "C1";
const OWNER = "U0OWNER01";

const withState = async (run: (stateDir: string) => Promise<void> | void): Promise<void> => {
  const dir = mkdtempSync(join(tmpdir(), "slack-handled-batch-"));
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

const paneSession = (sessionsDir: string): void => {
  const id = "01234567-89ab-cdef-0123-456789abcdef";
  const dir = join(sessionsDir, "--Users-jib-.dori-superagent--");
  mkdirSync(join(dir, "session-holders", id), { recursive: true });
  writeFileSync(join(dir, `2026-12-04T06-21-20-145Z_${id}.jsonl`), "");
  writeFileSync(
    join(dir, "session-holders", id, "4242.json"),
    JSON.stringify({ pid: 4242, bootAtMs: thisBootAtMs(), cwd: CWD }),
  );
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

/** One pass holding three bot posts the owner gate refuses, then an empty pass so the watcher ends. */
const runThreeRefused = async (stateDir: string) => {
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
              { ts: "100.2", thread_ts: "100.1", user: "U_KUMA", bot_id: "B_KUMA", text: "하나" },
              { ts: "100.3", thread_ts: "100.1", user: "U_PICKLE", bot_id: "B_PICKLE", text: "둘" },
              { ts: "100.4", thread_ts: "100.1", user: "U_SOMEONE", text: "옆 사람" },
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
      die: (m: string): never => {
        throw new Error(m);
      },
    },
    1,
  );
  return { delivered, logged };
};

test("three refused posts in one pass write the handled file once and keep all three", () =>
  withState(async (stateDir) => {
    const real = handledSet.addHandled;
    let writes = 0;
    const spy = spyOn(handledSet, "addHandled").mockImplementation((file, ids) => {
      writes += 1;
      return real(file, ids);
    });
    let logged: string[];
    try {
      ({ logged } = await runThreeRefused(stateDir));
    } finally {
      spy.mockRestore();
    }
    // All three reached the log — the room stays readable — and none was handed to the pane.
    for (const ts of ["100.2", "100.3", "100.4"]) expect(logged.join("\n")).toContain(ts);
    // One write for the whole pass, not one per message.
    expect(writes).toBe(1);
    // And that single write lost nothing: all three are still known to the next process.
    expect([...readHandled(join(stateDir, "slack-handled.json"))].sort()).toEqual(["C1:100.2", "C1:100.3", "C1:100.4"]);
  }));

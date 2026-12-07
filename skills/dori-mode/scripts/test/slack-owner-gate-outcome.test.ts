/**
 * The gate outcome, not the warning text: with a malformed owner id the receiver must take nothing. It used to return `{}`,
 * which `runSlackInbound` read as "no filter" — so the typo opened the gate while the warning claimed the opposite.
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
const LEAD = "t99";
const CHANNEL = "C1";

const withState = async (run: (stateDir: string) => Promise<void> | void): Promise<void> => {
  const dir = mkdtempSync(join(tmpdir(), "slack-gate-"));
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

const runWithGate = async (stateDir: string, rawOwner: string, sender = "U_SOMEONE") => {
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
            unread_replies: [{ ts: "100.2", thread_ts: "100.1", user: sender, text: "빌드 다시 돌려봐" }],
          },
        ],
      });
    }
    return ok({ ok: true, messages: [] });
  };
  const delivered: string[] = [];
  const enough = new Error("enough passes");
  let waits = 0;
  let stopWatcher: () => void = () => {};
  const until = new Promise<void>((resolve) => {
    stopWatcher = resolve;
  });
  await runSlackInbound(
    {
      config: config(stateDir),
      auth: { token: "t" },
      clock: {
        now: () => Date.now(),
        sleep: async (ms: number) => {
          if (ms >= 60_000) {
            if (++waits > 2) stopWatcher();
            await Bun.sleep(2);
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
      ownerGate: ownerFrom(rawOwner),
      log: () => {},
      print: () => {},
      env: {},
      die: (m: string) => {
        throw new Error(m);
      },
    },
    1,
  ).catch((e: unknown) => {
    if (e !== enough) throw e;
  });
  return delivered;
};

test("a malformed owner id hands nothing to the pane", () =>
  withState(async (stateDir) => {
    expect(await runWithGate(stateDir, "xoxp-not-an-id")).toEqual([]);
  }));

test("an unset owner id hands nothing to the pane", () =>
  withState(async (stateDir) => {
    expect(await runWithGate(stateDir, "")).toEqual([]);
  }));

// Parameterised over both member-id prefixes: `U…`, and `W…` on Enterprise Grid. A `W…` owner that was refused or matched
// nobody would leave the pane silent, so it gets the same positive assertion as `U…`. One test per owner, not a loop: the
// fixture's own drain is most of the budget, so two runs in one test would overrun the test timeout.
for (const owner of ["U0OWNER01", "W0OWNER01"]) {
  test(`a member-shaped owner id (${owner}) still lets that owner's message through`, () =>
    withState(async (stateDir) => {
      const delivered = await runWithGate(stateDir, owner, owner);
      expect(delivered).toHaveLength(1);
      expect(delivered[0]).toContain("msg=100.2");
    }));
}

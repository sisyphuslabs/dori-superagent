/**
 * With no owner id the receiver hands every member's message to an agent that holds tools; with a malformed one it refuses
 * every message. Both are silent failures unless they are said out loud, so this pins the parse and the warning. An id of
 * a kind no message carries is refused at startup: it can match nobody, so accepting it made the room go quiet with no
 * visible reason. A `W…` id is a member id on Enterprise Grid and must keep working.
 */
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runSlackInbound } from "../src/cli-slack.ts";
import { type DoriConfig, defaultConfig } from "../src/config.ts";
import type { Http } from "../src/messenger/http.ts";
import { ownerFrom, ownerIdRefusal } from "../src/messenger/slack-identity.ts";
import { ThreadLedger } from "../src/messenger/thread-ledger.ts";
import type { ChosenRuntimes, Ran, Runner } from "../src/run.ts";

const CWD = "/tmp/dori-test-workspace";

/** Prefixes the gate must refuse, one sample id each. The parser test and the receiver test both read this list, so a prefix
 * added to one side cannot silently skip the other. */
const REFUSED_PREFIXES = [
  ["A0AB12CD3", "A"],
  ["B0AB12CD3", "B"],
  ["C0AB12CD3", "C"],
  ["D0AB12CD3", "D"],
  ["E0AB12CD3", "E"],
  ["G0AB12CD3", "G"],
  ["S0AB12CD3", "S"],
  ["T0AB12CD3", "T"],
] as const;

const withState = async (run: (stateDir: string) => Promise<void> | void): Promise<void> => {
  const dir = mkdtempSync(join(tmpdir(), "slack-owner-id-"));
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

const capture = (raw: string | undefined) => {
  const said: string[] = [];
  const original = console.log;
  console.log = (line: string) => said.push(String(line));
  try {
    const result = ownerFrom(raw);
    return { result, said };
  } finally {
    console.log = original;
  }
};

test("a well-formed owner id is passed through", () => {
  const { result, said } = capture("U0AB12CD3");
  expect(result).toEqual({ kind: "owner", ownerId: "U0AB12CD3" });
  expect(said).toEqual([]);
});

test("an Enterprise Grid member id (W…) is the owner too: Grid issues user ids with that prefix", () => {
  const { result, said } = capture("W012A3CDE");
  expect(result).toEqual({ kind: "owner", ownerId: "W012A3CDE" });
  expect(said).toEqual([]);
});

test("whitespace from a copied .env line is trimmed, not treated as a bad id", () => {
  const { result, said } = capture("  U0AB12CD3\n");
  expect(result).toEqual({ kind: "owner", ownerId: "U0AB12CD3" });
  expect(said).toEqual([]);
});

test("a bot-account id (B…) is refused at startup: bot posts are filtered before the owner compare", () => {
  const { result, said } = capture("B0AB12CD3");
  expect(result).toEqual({ kind: "not-user-id", prefix: "B" });
  expect(said).toEqual([]);
});

test("an id Slack issued without a digit (USLACKBOT) parses as the owner and says out loud that it receives nothing", () => {
  const { result, said } = capture("USLACKBOT");
  expect(result).toEqual({ kind: "owner", ownerId: "USLACKBOT" });
  // Accepted, but bot posts are filtered before the owner comparison: starting quietly is the silent no-answer state.
  expect(said).toHaveLength(1);
  expect(said[0]).toContain("bot account");
  expect(said[0]).toContain("receives nothing");
});

test("a Grid member id without a digit (WSLACKBOT) is the owner, silently", () => {
  const { result, said } = capture("WSLACKBOT");
  expect(result).toEqual({ kind: "owner", ownerId: "WSLACKBOT" });
  expect(said).toEqual([]);
});

test("a pasted placeholder is not an owner id: it takes the warn-and-run path, never a silent start", () => {
  // Each of these starts with `U`, so a prefix-only rule started a receiver that answered nobody with no warning at all.
  for (const raw of ["U-REPLACE-ME", "USER_ID_GOES_HERE", "U0ABC DEF", "U0ABC\nU0DEF"]) {
    const { result, said } = capture(raw);
    expect({ raw, result }).toEqual({ raw, result: { kind: "refuse", why: "malformed" } });
    expect(said).toHaveLength(1);
  }
});

test("every refused prefix is refused by the parser", () => {
  for (const [raw, prefix] of REFUSED_PREFIXES) {
    const { result, said } = capture(raw);
    expect(result).toEqual({ kind: "not-user-id", prefix });
    // Refused without echoing the value, and without a warning that would let the receiver keep running and take nothing.
    expect(said).toEqual([]);
    // The line names the variable and never the value; its sentence is free to change.
    const line = ownerIdRefusal(prefix);
    expect(line).toContain("DORI_SLACK_OWNER_ID");
    expect(line).not.toContain(raw);
  }
});

test("an uppercased word given a digit is still not a Slack object id of a refused prefix", () => {
  const { result, said } = capture("OWNER1");
  expect(result).toEqual({ kind: "refuse", why: "malformed" });
  expect(said).toHaveLength(1);
});

test("a non-member id stops the receiver before it takes a single message", async () => {
  for (const [raw, prefix] of REFUSED_PREFIXES) {
    // One-shot (`minutes = 0`): the call runs at most one pass and returns, so a regression cannot hang here — without the
    // guard it reaches the HTTP stub and both assertions below go red, with no stop hook or sleep race to arrange.
    let requests = 0;
    let died: string | undefined;
    const http: Http = async () => {
      requests += 1;
      return { status: 200, headers: {}, body: JSON.stringify({ ok: true, user_id: "U_BOT" }) };
    };
    const failure: { value?: Error } = {};
    await withState(async (stateDir) => {
      await runSlackInbound(
        {
          config: config(stateDir),
          auth: { token: "t" },
          clock: { now: () => Date.now(), sleep: async () => {} },
          run: noRunner,
          http,
          ledger: new ThreadLedger(join(stateDir, "slack-threads.json")),
          rts: quietPane,
          pollMs: 2,
          ownerGate: capture(raw).result,
          log: () => {},
          print: () => {},
          env: {},
          die: (m: string): never => {
            died = m;
            throw new Error(m);
          },
        },
        0,
      ).catch((e: unknown) => {
        failure.value = e as Error;
      });
    });
    // The exact line, not "some error mentioning the variable": a different failure must not pass for this refusal.
    expect(failure.value?.message).toEqual(ownerIdRefusal(prefix));
    expect(died).toBe(ownerIdRefusal(prefix));
    // Not even `auth.test`: the refusal happens before the receiver talks to Slack at all.
    expect(requests).toBe(0);
  }
});

test("an unset id refuses every message and names the variable", () => {
  const { result, said } = capture(undefined);
  expect(result).toEqual({ kind: "refuse", why: "unset" });
  expect(said).toHaveLength(1);
  expect(said[0]).toContain("DORI_SLACK_OWNER_ID");
  expect(said[0]).toContain("refusing every Slack message");
});

test("a blank id is treated as unset, not as a filter that drops everyone", () => {
  const { result, said } = capture("   ");
  expect(result).toEqual({ kind: "refuse", why: "unset" });
  expect(said).toHaveLength(1);
  expect(said[0]).toContain("DORI_SLACK_OWNER_ID");
});

test("a malformed id refuses every message, and the value is not echoed", () => {
  const { result, said } = capture("xoxp-SECRET-TOKEN");
  expect(result).toEqual({ kind: "refuse", why: "malformed" });
  expect(said).toHaveLength(1);
  expect(said[0]).toContain("refusing every message");
  // A mispasted token must never reach the lead pane's transcript.
  expect(said[0]).not.toContain("SECRET");
});

test("an uppercased word is a malformed id (warn and run), not an id of another kind", () => {
  for (const raw of ["OWNER", "TODO"]) {
    const { result, said } = capture(raw);
    expect(result).toEqual({ kind: "refuse", why: "malformed" });
    expect(said).toHaveLength(1);
  }
});

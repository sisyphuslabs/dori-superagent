/**
 * The wiring, not the parser: `DORI_SLACK_OWNER_ID` reaches `ownerFrom` and a refusal stops `dori inbound slack` before it
 * talks to Slack at all. The unit tests pin `ownerFrom`; this pins that the intake path acts on its answer.
 */
import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { ownerIdRefusal } from "../src/messenger/slack-identity.ts";
import { run } from "../src/run.ts";
import { withState } from "./fakes.ts";

const cli = join(import.meta.dir, "../src/cli.ts");
const recorder = join(import.meta.dir, "record-fetch.ts");

const invokeInbound = async (stateDir: string, ownerId: string) => {
  const config = join(stateDir, "config.json");
  const log = join(stateDir, "fetch.jsonl");
  writeFileSync(config, JSON.stringify({ stateDir: join(stateDir, "state"), defaultCwd: stateDir, hooks: {} }));
  const r = await run(
    [
      "env",
      "-u",
      "DORI_SLACK_COOKIE",
      "-u",
      "DORI_SLACK_TOKEN_FILE",
      `DORI_CONFIG=${config}`,
      `DORI_STATE_DIR=${join(stateDir, "state")}`,
      `DORI_SLACK_OWNER_ID=${ownerId}`,
      "DORI_SLACK_TOKEN=xoxp-not-a-real-token",
      `DORI_TEST_FETCH_LOG=${log}`,
      process.execPath,
      "--preload",
      recorder,
      cli,
      "inbound",
      "slack",
    ],
    // 4s, not Bun's default: the child cannot exit before the reply loop's own 1.5s sleep timer fires (measured 1.58s
    // per run), so this leaves ~2.4s for the pass on a loaded runner. A per-test timeout argument is what the ratchet's
    // no-flake-masking rule forbids, so the bound lives here, at the wait itself.
    { timeoutMs: 4_000 },
  );
  const calls = existsSync(log)
    ? readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { url: string; body: unknown })
    : [];
  return { ...r, calls };
};

test("a refused owner id stops `dori inbound slack` before it calls Slack", async () => {
  const state = withState();
  try {
    const r = await invokeInbound(state.dir, "A0AB12CD3");
    expect(r.code).toBe(1);
    expect(r.err).toContain(ownerIdRefusal("A"));
    expect(`${r.out}${r.err}`).not.toContain("INBOUND_READY");
    expect(r.calls).toEqual([]);
  } finally {
    state.done();
  }
});

test("a grid member owner id gets past the gate and runs a whole pass to completion", async () => {
  const state = withState();
  try {
    const r = await invokeInbound(state.dir, "W012A3CDE");
    expect(`${r.out}${r.err}`).toContain("INBOUND_READY slack");
    // One-shot exit 0: INBOUND_READY alone would also print for a run that died right after it.
    expect(r.code).toBe(0);
    // The three calls a whole pass makes, in a set: `auth.test` for the identity, then the threads view and the unread
    // counts. A regression that loses either reader answers nobody even though it printed READY.
    const methods = new Set(r.calls.map((c) => c.url.split("/").pop()));
    expect([...methods].sort()).toEqual(["auth.test", "client.counts", "subscriptions.thread.getView"]);
    expect(r.calls.every((c) => c.url.startsWith("https://slack.com/api/"))).toBe(true);
  } finally {
    state.done();
  }
});

import { expect, test } from "bun:test";
import { join } from "node:path";

import type { Http } from "../src/messenger/http.ts";
import { Slack } from "../src/messenger/slack.ts";
import { pollSlackInbound } from "../src/messenger/slack-inbound.ts";
import { ThreadLedger } from "../src/messenger/thread-ledger.ts";
import { fakeClock, withState } from "./fakes.ts";

const state = withState();
const ROOTS = ["100.1", "200.1"] as const;

/** Two followed threads with one new reply each; `refuse` names the Slack error a thread or a method answers. */
async function twoThreads(name: string, refuse: Record<string, string>) {
  const http: Http = async (req) => {
    const method = req.url.split("/").pop() ?? "";
    const raw = String(req.body ?? "");
    const p: Record<string, unknown> = raw.startsWith("{")
      ? JSON.parse(raw)
      : Object.fromEntries(new URLSearchParams(raw));
    const error = refuse[String(p["ts"])] ?? refuse[method];
    if (error === "NETWORK") throw new Error("NETWORK");
    if (error === "no answer") throw new DOMException("The operation timed out.", "TimeoutError");
    const reply = {
      ts: String(Number(p["ts"]) + 1),
      thread_ts: p["ts"],
      user: "U_OWNER",
      text: `reply in ${String(p["ts"])}`,
    };
    const messages = Number(reply.ts) > Number(p["oldest"]) ? [reply] : [];
    return { status: 200, headers: {}, body: JSON.stringify(error ? { ok: false, error } : { ok: true, messages }) };
  };
  const file = join(state.dir, `${name}.json`);
  const setup = new ThreadLedger(file);
  for (const ts of ROOTS) await setup.record("C1", ts, ts);
  const warned: string[] = [];
  const process = () => {
    const ledger = new ThreadLedger(file);
    const slack = new Slack(http, fakeClock(0), { token: "t" }, "https://slack.test/api", ledger);
    const poll = async (afterPrint?: (mark: () => Promise<void>) => void) =>
      (
        await pollSlackInbound(slack, ledger, {
          selfUserId: "U_DORI",
          warn: (m) => warned.push(m),
          ...(afterPrint ? { afterPrint } : {}),
        })
      ).map((i) => i.text);
    return { ledger, poll };
  };
  return { process, warned, refuse };
}

test("a thread Slack no longer has is named once and dropped; the threads after it are read in the same poll", async () => {
  const s = await twoThreads("gone", { "100.1": "thread_not_found" });
  const { ledger, poll } = s.process();
  expect(await poll()).toEqual(["reply in 200.1"]);
  expect(await poll()).toEqual([]);
  expect(s.warned).toEqual([expect.stringContaining("C1:100.1: thread_not_found")]);
  expect((await ledger.list()).map((t) => t.rootTs)).toEqual(["200.1"]);
});

test("a thread this token cannot read now is skipped and kept: it is read again once it can be", async () => {
  const s = await twoThreads("left", { "100.1": "missing_scope" });
  const { poll } = s.process();
  expect(await poll()).toEqual(["reply in 200.1"]);
  delete s.refuse["100.1"];
  expect(await poll()).toEqual(["reply in 100.1"]);
});

test("any other failure fails the whole poll, and nothing it had read is lost", async () => {
  for (const [name, why] of [
    ["service", "internal_error"],
    ["token", "token_revoked"],
    ["network", "NETWORK"],
    ["silence", "no answer"],
  ] as const) {
    const s = await twoThreads(name, { "200.1": why });
    const { poll } = s.process();
    await expect(poll()).rejects.toThrow(why);
    delete s.refuse["200.1"];
    expect(await poll()).toEqual(["reply in 100.1", "reply in 200.1"]);
  }
});

test("a process that ends before it printed leaves the replies for the next one", async () => {
  const s = await twoThreads("killed", {});
  let mark = async (): Promise<void> => {};
  expect(await s.process().poll(() => {})).toHaveLength(2);
  expect(await s.process().poll((m) => (mark = m))).toHaveLength(2);
  await mark();
  expect(await s.process().poll()).toEqual([]);
});

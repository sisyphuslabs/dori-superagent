import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";

import type { Http } from "../src/messenger/http.ts";
import { Slack } from "../src/messenger/slack.ts";
import { pollSlackInbound } from "../src/messenger/slack-inbound.ts";
import { ThreadLedger } from "../src/messenger/thread-ledger.ts";
import { fakeClock, withState } from "./fakes.ts";

const state = withState();
afterEach(() => {});

const root = "1000.1";
const replies = Array.from({ length: 120 }, (_, n) => ({
  ts: `${2000 + n}.1`,
  thread_ts: root,
  user: "U_OWNER",
  text: `r${n}`,
}));

/** Slack with 120 new replies in one thread, 50 to a page. While `down`, it answers every page after the first with that. */
const slackOf = (first: "newest" | "oldest", down: { status: number }): Http => {
  return async ({ url, body }) => {
    const p = new URLSearchParams(String(body));
    const answer = (b: object) => ({ status: 200, headers: {}, body: JSON.stringify({ ok: true, ...b }) });
    if (url.endsWith("/subscriptions.thread.getView"))
      return answer({ threads: [{ root_msg: { ts: root, channel: "C1" }, unread_replies: replies.slice(-3) }] });
    if (!url.endsWith("/conversations.replies")) return answer({});
    const from = Number(p.get("cursor") ?? 0);
    if (from > 0 && down.status !== 200) return { status: down.status, headers: {}, body: "" };
    const unread = replies.filter((m) => Number(m.ts) > Number(p.get("oldest")));
    const left = unread.length - from;
    const messages = first === "newest" ? unread.slice(Math.max(0, left - 50), left) : unread.slice(from, from + 50);
    return answer({ messages, response_metadata: { next_cursor: left > 50 ? String(from + 50) : "" } });
  };
};

const setUp = async (name: string, first: "newest" | "oldest", down: { status: number }) => {
  const ledger = new ThreadLedger(join(state.dir, `${name}.json`));
  await ledger.record("C1", root, root);
  const slack = new Slack(slackOf(first, down), fakeClock(0), { token: "t" }, "https://slack.test/api", ledger);
  return async () => (await pollSlackInbound(slack, ledger, { selfUserId: "U_DORI" })).map((i) => i.text);
};
const all = replies.map((m) => m.text).sort();

test.each(["newest", "oldest"] as const)("a long thread is read to its end, the %s page first", async (first) => {
  const poll = await setUp(first, first, { status: 200 });
  expect((await poll()).sort()).toEqual(all);
});

test.each([429, 500])(
  "a page that fails with %d costs nothing: the next poll reads the thread again",
  async (status) => {
    const down: { status: number } = { status };
    const poll = await setUp(String(status), "newest", down);
    await expect(poll()).rejects.toThrow(String(status));
    down.status = 200;
    expect((await poll()).sort()).toEqual(all);
  },
);

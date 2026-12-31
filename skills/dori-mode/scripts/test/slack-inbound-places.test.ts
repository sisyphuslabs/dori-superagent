import { afterAll, expect, test } from "bun:test";
import { copyFileSync, existsSync } from "node:fs";
import { join } from "node:path";

import type { Http } from "../src/messenger/http.ts";
import { Slack } from "../src/messenger/slack.ts";
import { pollSlackInbound } from "../src/messenger/slack-inbound.ts";
import { ThreadLedger } from "../src/messenger/thread-ledger.ts";
import { fakeClock, withState } from "./fakes.ts";

// Every order in which a person's replies and Dori's first post can meet a poll. What a person wrote is printed, and
// once the setting is on and one poll is over, never again, neither here nor on the next machine.
const state = withState();
afterAll(() => state.done());

/** Who opened the thread. A second thread is always followed, so that each poll makes every call. */
const ROOTS = ["ours", "theirs"] as const;
/** Whether a reply was there before the poll that the rest happens around. */
const BEFORE = ["X", ""] as const;
const EVENTS = ["", "post", "W post", "post W", "W post V"] as const;
/** The moment of those events: with a call, they happen once it was answered. */
const MOMENTS = [
  "before the poll",
  "subscriptions.thread.getView",
  "conversations.replies",
  "client.counts",
  "printed, not marked",
  "after the poll",
] as const;
/** The threads view: a bot token has none; Slack lists a reply until it is read there, or for much longer. */
const VIEWS = ["none", "until printed", "for ever"] as const;
const SETTINGS = ["from the start", "later"] as const;

type Msg = { readonly ts: string; readonly thread_ts: string; readonly user: string; readonly text: string };
type Case = readonly [
  (typeof ROOTS)[number],
  (typeof BEFORE)[number],
  (typeof EVENTS)[number],
  (typeof MOMENTS)[number],
  (typeof VIEWS)[number],
  (typeof SETTINGS)[number],
];
const cases = ROOTS.flatMap((root) =>
  BEFORE.flatMap((before) =>
    EVENTS.flatMap((events) =>
      MOMENTS.flatMap((moment) =>
        VIEWS.flatMap((view) => SETTINGS.map((setting): Case => [root, before, events, moment, view, setting])),
      ),
    ),
  ),
);

const check = async ([root, before, events, moment, view, setting]: Case, n: number): Promise<void> => {
  const said: Msg[] = [];
  const listed = new Set<string>();
  const rootTs = "10.1";
  let clock = 10;
  const file = join(state.dir, `${n}.json`);
  let ledger = new ThreadLedger(file);
  const happen = async (what: string) => {
    for (const text of what.split(" ").filter(Boolean)) {
      const ts = `${++clock}.1`;
      said.push({ ts, thread_ts: rootTs, user: text === "post" ? "U_DORI" : "U_OWNER", text });
      // As `dori send` does it: a process of its own, on the same file.
      if (text === "post") await new ThreadLedger(file).record("C1", rootTs, ts);
    }
  };
  let pending = "";
  const at = async (now: string) => {
    if (now !== moment) return;
    const what = pending;
    pending = "";
    await happen(what);
  };
  const http: Http = async ({ url, body }) => {
    const method = url.split("/").at(-1) ?? "";
    const json = (b: object) => ({ status: 200, headers: {}, body: JSON.stringify(b) });
    const answer = () => {
      const q = new URLSearchParams(String(body));
      if (method === "conversations.replies" && q.get("channel") === "C1")
        return json({ ok: true, messages: said.filter((m) => Number(m.ts) > Number(q.get("oldest"))) });
      if (method !== "subscriptions.thread.getView") return json({ ok: true });
      if (view === "none") return json({ ok: false, error: "not_allowed_token_type" });
      const unread = said.filter((m) => m.user !== "U_DORI" && !(view === "until printed" && listed.has(m.ts)));
      return json({ ok: true, threads: [{ root_msg: { channel: "C1", ts: rootTs }, unread_replies: unread }] });
    };
    const answered = answer();
    await at(method);
    return answered;
  };
  const slack = new Slack(http, fakeClock(0), { token: "t" }, "https://slack.test/api");
  await ledger.record("C0", "1.1", "1.1");
  if (root === "ours") await ledger.record("C1", rootTs, rootTs);

  let viewOnce = setting === "from the start";
  const poll = async (): Promise<string[]> => {
    let mark = async () => {};
    const afterPrint = (m: typeof mark) => void (mark = m);
    const got = await pollSlackInbound(slack, ledger, { selfUserId: "U_DORI", viewOnce, afterPrint });
    for (const m of got) listed.add(m.ts);
    await at("printed, not marked");
    await mark();
    return got.map((m) => String(m.text));
  };

  await happen(before);
  pending = events;
  await at("before the poll");
  const printed = await poll();
  await at("after the poll");
  if (setting === "later") {
    printed.push(...(await poll()));
    viewOnce = true;
  }
  printed.push(...(await poll()));

  // A bot token cannot see what came before our first post in their thread, nor a thread it could only have viewed.
  const order = `${before} ${events}`.split(" ").filter(Boolean);
  const blind = view === "none" && root === "theirs";
  const visible = blind ? order.slice(order.includes("post") ? order.indexOf("post") : order.length) : order;
  const expected = visible.filter((text) => text !== "post").toSorted();
  expect([...new Set(printed)].toSorted()).toEqual(expected);
  if (setting === "from the start") expect(printed.toSorted()).toEqual(expected);

  expect(await poll()).toEqual([]);
  if (existsSync(file)) copyFileSync(file, `${file}.next`);
  ledger = new ThreadLedger(`${file}.next`);
  expect(await poll()).toEqual([]);
  await happen("Z");
  expect([await poll(), await poll()]).toEqual([blind && !order.includes("post") ? [] : ["Z"], []]);
};

// Apart, so that no single test runs long on a busy machine.
const groups = Map.groupBy(cases.entries(), ([, [root, before, events]]) =>
  [root, before, events].map((part) => part || "-").join(" | "),
);
test.each([...groups])("what a person wrote is printed, and once: %s", async (_, group) => {
  const wrong: string[] = [];
  for (const [n, one] of group)
    await check(one, n).catch((e: unknown) => {
      wrong.push(
        `${one.map((part) => part || "-").join(" | ")}: ${e instanceof Error ? Bun.stripANSI(e.message).replaceAll(/\s+/g, " ").slice(0, 160) : e}`,
      );
    });
  expect(wrong).toEqual([]);
});

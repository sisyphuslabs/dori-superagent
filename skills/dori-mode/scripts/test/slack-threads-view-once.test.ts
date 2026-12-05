/**
 * Slack's Threads view keeps returning a reply as unread until the owner reads it in the app, so polling the same view
 * twice must hand the message over once. The ledger, not the view, is what decides it was already handled.
 */
import { expect, test } from "bun:test";
import { join } from "node:path";

import type { Http, HttpRequest, HttpResponse } from "../src/messenger/http.ts";
import { Slack } from "../src/messenger/slack.ts";
import { pollSlackInbound } from "../src/messenger/slack-inbound.ts";
import { ThreadLedger } from "../src/messenger/thread-ledger.ts";
import { fakeClock, withState } from "./fakes.ts";

const SELF = "U_DORI";
const ROOT = "1000.000100";
const state = withState();

const replyingSlack = (calls: string[]) => {
  const http: Http = async (req: HttpRequest): Promise<HttpResponse> => {
    const method = req.url.split("/").pop() ?? "";
    calls.push(method);
    const reply = (value: object) => ({ status: 200, headers: {}, body: JSON.stringify(value) });
    if (method === "subscriptions.thread.getView")
      return reply({
        ok: true,
        threads: [
          {
            root_msg: { channel: "C1" },
            unread_replies: [{ ts: "2000.000200", thread_ts: ROOT, user: "U_OWNER", text: "go ahead" }],
          },
        ],
      });
    if (method === "client.counts") return reply({ ok: true, channels: [], ims: [], mpims: [] });
    if (method === "conversations.replies") return reply({ ok: true, messages: [] });
    return reply({ ok: true });
  };
  return http;
};

test("a threads-view reply still marked unread is handed over once, not on every poll", async () => {
  const calls: string[] = [];
  const ledger = new ThreadLedger(join(state.dir, "twice.json"));
  const slack = new Slack(replyingSlack(calls), fakeClock(0), { token: "xoxp-t" }, "https://slack.test/api", ledger);
  const handled = new Set<string>();

  const first = await pollSlackInbound(slack, ledger, { selfUserId: SELF, handled });
  expect(first.map((i) => i.ts)).toEqual(["2000.000200"]);
  for (const i of first) if (i.source === "threads-view") handled.add(`${i.channel}:${i.ts}`);

  const second = await pollSlackInbound(slack, ledger, { selfUserId: SELF, handled });
  expect(second).toEqual([]);
});

test("a newer reply in the same thread still arrives after one was handled", async () => {
  const ledger = new ThreadLedger(join(state.dir, "newer.json"));
  let ts = "2000.000200";
  const http: Http = async (req: HttpRequest): Promise<HttpResponse> => {
    const method = req.url.split("/").pop() ?? "";
    const reply = (value: object) => ({ status: 200, headers: {}, body: JSON.stringify(value) });
    if (method === "subscriptions.thread.getView")
      return reply({
        ok: true,
        threads: [
          { root_msg: { channel: "C1" }, unread_replies: [{ ts, thread_ts: ROOT, user: "U_OWNER", text: "more" }] },
        ],
      });
    if (method === "client.counts") return reply({ ok: true, channels: [], ims: [], mpims: [] });
    if (method === "conversations.replies") return reply({ ok: true, messages: [] });
    return reply({ ok: true });
  };
  const slack = new Slack(http, fakeClock(0), { token: "xoxp-t" }, "https://slack.test/api", ledger);

  expect((await pollSlackInbound(slack, ledger, { selfUserId: SELF })).map((i) => i.ts)).toEqual(["2000.000200"]);
  ts = "2000.000300";
  expect((await pollSlackInbound(slack, ledger, { selfUserId: SELF })).map((i) => i.ts)).toEqual(["2000.000300"]);
});

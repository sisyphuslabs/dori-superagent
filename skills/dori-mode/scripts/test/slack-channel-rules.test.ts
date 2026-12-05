/**
 * The slack channel's own rules: a threaded question is answered in its thread, and an answer past the body limit is cut
 * into parts instead of being sent as one body Slack would reject.
 */
import { expect, test } from "bun:test";

import { postAnswer } from "../src/messenger/channel.ts";
import type { Http, HttpRequest, HttpResponse } from "../src/messenger/http.ts";
import { Slack } from "../src/messenger/slack.ts";
import { MAX_SLACK_CHARS, slackChannel } from "../src/messenger/slack-channel.ts";

const ok = (body: unknown): HttpResponse => ({ status: 200, headers: {}, body: JSON.stringify(body) });

const recorder = () => {
  const posted: Record<string, unknown>[] = [];
  const http: Http = async (req: HttpRequest) => {
    posted.push(JSON.parse(String(req.body)) as Record<string, unknown>);
    return ok({ ok: true, channel: "C1", ts: "1.1" });
  };
  return { posted, channel: slackChannel(new Slack(http, { now: () => 0, sleep: async () => {} }, { token: "t" })) };
};

test("a threaded answer goes into its thread", async () => {
  const { posted, channel } = recorder();
  await channel.post({ platform: "slack", room: "C1", messageId: "1.2", thread: "1.0" }, "답", true);
  expect(posted[0]).toMatchObject({ channel: "C1", thread_ts: "1.0", text: "답" });
});

test("an answer past the body limit is split into parts instead of being rejected", async () => {
  const { posted, channel } = recorder();
  expect(channel.limit).toBe(MAX_SLACK_CHARS);
  await postAnswer(channel, { platform: "slack", room: "C1", messageId: "1.2" }, "가".repeat(MAX_SLACK_CHARS + 100));
  expect(posted).toHaveLength(2);
  expect(String(posted[0]?.["text"])).toContain("…(이어서)");
  expect(String(posted[1]?.["text"])).not.toContain("…(이어서)");
});

import { afterAll, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { closeLane, discoverWorktrees } from "../src/done-flow.ts";
import { Discord } from "../src/messenger/discord.ts";
import { fetchHttp, type Http } from "../src/messenger/http.ts";
import { Slack } from "../src/messenger/slack.ts";
import { pollSlackInbound } from "../src/messenger/slack-inbound.ts";
import { ThreadLedger } from "../src/messenger/thread-ledger.ts";
import { run } from "../src/run.ts";
import { checkSignal, doneSyntaxErrors } from "../src/signals.ts";
import { parseSignal } from "../src/signals-parse.ts";
import { depsFor, fakeClock, newWorld, withState } from "./fakes.ts";

const state = withState();
afterAll(() => state.done());

test("file json signal checks own properties only and rejects prototype keys", async () => {
  const f = join(state.dir, "empty.json");
  writeFileSync(f, "{}");
  const proto = await checkSignal(`file ${f} json:.__proto__={}`, run, { cwd: state.dir });
  expect(proto.ok).toBe(false);
  expect(proto.detail).toBe("no field .__proto__");
});

test("command signal scrubs messenger secret environment variables from subprocesses", async () => {
  const prev = {
    DORI_SLACK_TOKEN: process.env["DORI_SLACK_TOKEN"],
    DORI_TELEGRAM_TOKEN: process.env["DORI_TELEGRAM_TOKEN"],
    DORI_DISCORD_TOKEN: process.env["DORI_DISCORD_TOKEN"],
  };
  process.env["DORI_SLACK_TOKEN"] = "xoxb-secret-test";
  process.env["DORI_TELEGRAM_TOKEN"] = "tg-secret-test";
  process.env["DORI_DISCORD_TOKEN"] = "dc-secret-test";
  try {
    const res = await checkSignal(
      'command ["sh","-c","printf %s \\"${DORI_SLACK_TOKEN:-none}:${DORI_TELEGRAM_TOKEN:-none}:${DORI_DISCORD_TOKEN:-none}\\""] stdout~"^none:none:none$"',
      run,
      { cwd: state.dir },
    );
    expect(res.ok).toBe(true);
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("url signal sends bounded timeoutMs/maxBytes and fetchHttp refuses oversized bodies", async () => {
  let seenReq: { timeoutMs?: number | undefined; maxBytes?: number | undefined } | undefined;
  const http: Http = async (req) => {
    seenReq = { timeoutMs: req.timeoutMs, maxBytes: req.maxBytes };
    return { status: 200, headers: {}, body: "ok" };
  };
  const check = await checkSignal("url http://127.0.0.1/health", run, { http });
  expect(check.ok).toBe(true);
  expect(seenReq?.timeoutMs).toBeGreaterThan(0);
  expect(seenReq?.maxBytes).toBeGreaterThan(0);

  const server = Bun.serve({
    port: 0,
    fetch: () => new Response("x".repeat(4096)),
  });
  try {
    await expect(fetchHttp({ method: "GET", url: server.url.href, maxBytes: 128 })).rejects.toThrow("exceeded");
    const ok = await fetchHttp({ method: "GET", url: server.url.href, maxBytes: 8192 });
    expect(ok.status).toBe(200);
    expect(ok.body.length).toBe(4096);
  } finally {
    void server.stop(true);
  }
});

test("parseSignal rejects dot repo segments and flag-like published specs while keeping valid ones", () => {
  expect(parseSignal("merged owner/.github#7")).toEqual({ kind: "merged", repo: "owner/.github", n: "7" });
  expect(parseSignal("published @scope/pkg@1.2.3")).toEqual({ kind: "published", pkg: "@scope/pkg", version: "1.2.3" });
  for (const bad of [
    "merged owner/..#1",
    "closed ../repo#2",
    "merged -owner/repo#3",
    "published --registry=https://evil.test/@1.0.0",
    "published pkg@-1.0.0",
  ]) {
    expect(doneSyntaxErrors(bad)).toHaveLength(1);
  }
});

test("pollSlackInbound enforces allowedUsers allowlist when provided", async () => {
  const http: Http = async (req) => {
    if (req.url.includes("subscriptions.thread.getView")) {
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({
          ok: true,
          threads: [
            {
              root_msg: { channel: "C1" },
              unread_replies: [
                { ts: "10.1", thread_ts: "10.0", user: "U_STRANGER", text: "untrusted" },
                { ts: "10.2", thread_ts: "10.0", user: "U_OWNER", text: "trusted" },
              ],
            },
          ],
        }),
      };
    }
    return { status: 200, headers: {}, body: JSON.stringify({ ok: true }) };
  };
  const ledger = new ThreadLedger(join(state.dir, "allowlist-threads.json"));
  const slack = new Slack(http, fakeClock(0), { token: "xoxb-test" }, undefined, ledger);
  const got = await pollSlackInbound(slack, ledger, {
    selfUserId: "U_BOT",
    allowedUsers: new Set(["U_OWNER"]),
  });
  expect(got.map((m) => [m.user, m.text])).toEqual([["U_OWNER", "trusted"]]);
});

test("Discord.edit disables mentions just like Discord.send", async () => {
  const bodies: unknown[] = [];
  const dc = new Discord(
    async (req) => {
      bodies.push(JSON.parse(String(req.body)));
      return { status: 200, headers: {}, body: JSON.stringify({ id: "M1" }) };
    },
    fakeClock(0),
    "tok",
  );
  await dc.edit("C1", "M1", "update @everyone");
  expect(bodies).toEqual([{ content: "update @everyone", allowed_mentions: { parse: [] } }]);
});

test("discoverWorktrees and closeLane do not claim or delete a sibling lane's worktree", async () => {
  const wtList = [
    "worktree /repo",
    "branch refs/heads/main",
    "",
    "worktree /repo-wt/auth",
    "branch refs/heads/auth",
    "",
    "worktree /repo-wt/auth-fix",
    "branch refs/heads/auth-fix",
  ].join("\n");
  const authLane = {
    key: "auth",
    title: "auth",
    thread: "none",
    brief: "/b.md",
    done: "merged acme/app#1",
    cwd: "/repo",
    model: "m",
    openedAt: "2026-01-01T00:00:00Z",
    pane: "w:p1",
  };
  const siblingLane = { ...authLane, key: "auth-fix", pane: "w:p2" };
  const found = await discoverWorktrees(
    authLane,
    async () => ({ code: 0, out: wtList, err: "" }),
    [],
    ["auth", "auth-fix"],
  );
  expect(found).toEqual(["/repo-wt/auth"]);

  const world = newWorld();
  world.worktreeList = wtList;
  const deps = depsFor(world, fakeClock(Date.parse("2026-01-01T00:00:00Z")), state.dir);
  await deps.registry.write(authLane);
  await deps.registry.write(siblingLane);
  const res = await closeLane(deps, authLane, "done");
  expect(res.closed).toBe(true);
  expect(world.calls).toContainEqual(["git", "-C", "/repo", "worktree", "remove", "/repo-wt/auth"]);
  expect(world.calls).not.toContainEqual(["git", "-C", "/repo", "worktree", "remove", "/repo-wt/auth-fix"]);
});

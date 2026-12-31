import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withState } from "./fakes.ts";

let state: ReturnType<typeof withState>;
beforeEach(() => {
  state = withState();
});
afterEach(() => state.done());

test("dori inbound slack prints a reply, then marks it: the next run prints nothing", async () => {
  const preload = join(state.dir, "slack.ts");
  const ledger = join(state.dir, "slack-threads.json");
  writeFileSync(ledger, JSON.stringify([{ channel: "C1", rootTs: "100.1", seenTs: "100.1" }]));
  writeFileSync(
    preload,
    `globalThis.fetch = (async (url, init) => {
      const method = String(url).split("/").pop();
      const oldest = Number(new URLSearchParams(String(init?.body)).get("oldest"));
      const messages = method === "conversations.replies" && oldest < 101 ? [{ ts: "101.1", thread_ts: "100.1", user: "U_OWNER", text: "go ahead" }] : [];
      return Response.json({ ok: true, user_id: "U_DORI", messages });
    });`,
  );
  const inbound = async () => {
    const cli = join(import.meta.dir, "../src/cli.ts");
    const proc = Bun.spawn([process.execPath, "--preload", preload, cli, "inbound", "slack"], {
      env: { PATH: process.env["PATH"], HOME: state.dir, DORI_STATE_DIR: state.dir, DORI_SLACK_TOKEN: "xoxb-fake" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    expect([await proc.exited, err]).toEqual([0, ""]);
    return out.split("\n").filter((line) => line.startsWith("INBOUND "));
  };
  expect(await inbound()).toEqual(['INBOUND own-thread C1 100.1 101.1 U_OWNER "go ahead"']);
  expect(JSON.parse(readFileSync(ledger, "utf8"))).toEqual([{ channel: "C1", rootTs: "100.1", seenTs: "101.1" }]);
  expect(await inbound()).toEqual([]);
});

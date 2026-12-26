import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Worklog } from "../src/worklog.ts";
import { withState } from "./fakes.ts";

function fixture(source = "discord:100/200") {
  const state = withState();
  const config = join(state.dir, "config.json");
  const log = join(state.dir, "fetch.jsonl");
  writeFileSync(config, JSON.stringify({ stateDir: state.dir }));
  const worklog = new Worklog(state.dir);
  const { id } = worklog.add("Check the build", source, Date.now());
  const env: Record<string, string | undefined> = {
    PATH: process.env["PATH"],
    HOME: state.dir,
    DORI_CONFIG: config,
    DORI_STATE_DIR: state.dir,
    DORI_TEST_FETCH_LOG: log,
    DORI_DISCORD_TOKEN: "test",
    DORI_TELEGRAM_TOKEN: "123:fake",
    DORI_SLACK_TOKEN: "xoxb-test",
  };
  const children = new Set<ReturnType<typeof Bun.spawn>>();
  const spawn = (...args: string[]) => {
    const child = Bun.spawn(
      [
        process.execPath,
        "--preload",
        join(import.meta.dir, "record-fetch.ts"),
        join(import.meta.dir, "../src/cli.ts"),
        "followup",
        ...args,
      ],
      { env, stdout: "pipe", stderr: "pipe", stdin: "ignore", timeout: 10000 },
    );
    children.add(child);
    return child;
  };
  const start = async (...args: string[]) => {
    const child = spawn(...args);
    const reader = child.stdout.getReader();
    const first = await reader.read();
    reader.releaseLock();
    expect(new TextDecoder().decode(first.value)).toStartWith("FOLLOWUP_ARMED " + id + " ");
    return child;
  };
  const call = async (...args: string[]) => {
    const child = spawn(...args);
    const [code, out, err] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { code, out: out.trim(), err: err.trim() };
  };
  const posts = () =>
    existsSync(log)
      ? readFileSync(log, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
      : [];
  return {
    id,
    start,
    call,
    env,
    posts,
    worklog,
    [Symbol.dispose]() {
      for (const child of children) if (child.exitCode === null && !child.signalCode) child.kill();
      state.done();
    },
  };
}

const route = ["discord", "--to", "100", "--thread", "200"];
const fallback = "The build hasn't reported a result yet. Ask me to check it again.";
const timer = (id: string, seconds: string) => ["timer", id, ...route, "--seconds", seconds, "--text", fallback];

test("#10: a silent session still gets a bounded update in the original thread", async () => {
  using f = fixture();
  const child = await f.start(...timer(f.id, "1"));
  expect(await child.exited).toBe(0);
  expect(f.posts()).toEqual([
    {
      url: "https://discord.com/api/v10/channels/200/messages",
      body: { content: fallback, allowed_mentions: { parse: [] } },
    },
  ]);
  expect(JSON.parse((await f.call("list")).out)).toEqual([]);
  expect((await f.call(...timer(f.id, "1"))).code).not.toBe(0);
  expect(f.posts()).toHaveLength(1);
});

test("a killed timer fails the live check and the identical restart keeps its deadline", async () => {
  using f = fixture();
  const args = timer(f.id, "60");
  const original = await f.start(...args);
  const first = await f.call("list");
  expect(first.code).toBe(0);
  const [armed] = JSON.parse(first.out);
  expect(armed).toMatchObject({ id: f.id, pid: original.pid, source: "timer", state: "armed" });
  expect((await f.call(...args)).code).not.toBe(0);
  original.kill("SIGKILL");
  await original.exited;
  const lost = await f.call("list");
  expect(lost.code).not.toBe(0);
  expect(JSON.parse(lost.out)).toMatchObject([{ id: f.id, state: "lost" }]);
  expect((await f.call(...timer(f.id, "600"))).code).not.toBe(0);
  const replacement = await f.start(...args);
  expect(JSON.parse((await f.call("list")).out)).toMatchObject([
    { pid: replacement.pid, due: armed.due, state: "armed" },
  ]);
  expect(f.posts()).toEqual([]);
});

test("only one result can displace the timer, and it must use the original destination", async () => {
  using f = fixture("telegram:-1001/42");
  const where = ["telegram", "--to", "-1001", "--thread", "42"];
  const child = await f.start("timer", f.id, ...where, "--seconds", "2", "--text", fallback);
  const wrong = await f.call("send", f.id, "telegram", "--to", "-1001", "--text", "wrong topic");
  expect(wrong.code).not.toBe(0);
  const results = await Promise.all(["passed", "failed"].map((text) => f.call("send", f.id, ...where, "--text", text)));
  expect(results.filter((x) => x.code === 0)).toHaveLength(1);
  expect(await child.exited).toBe(0);
  expect(JSON.parse((await f.call("list", f.id)).out)).toMatchObject([{ state: "sent", receipt: "99" }]);
  expect(f.posts()).toMatchObject([
    { body: { chat_id: "-1001", message_thread_id: 42, text: results[0]?.code === 0 ? "passed" : "failed" } },
  ]);
  expect(f.posts()).toHaveLength(1);
});

test("an owner cancellation wins over a sleeping timer and a late result", async () => {
  using f = fixture();
  const child = await f.start(...timer(f.id, "1"));
  expect((await f.call("cancel", f.id)).code).toBe(0);
  expect((await f.call("send", f.id, ...route, "--text", "late")).code).not.toBe(0);
  expect(await child.exited).toBe(0);
  expect(f.posts()).toEqual([]);
});

test("an ambiguous provider response leaves one visible unresolved attempt, never an automatic repost", async () => {
  for (const failure of [{ DORI_TEST_NO_RECEIPT: "1" }, { DORI_TEST_FETCH_STATUS: "503" }]) {
    using f = fixture("slack:D1/10.0");
    Object.assign(f.env, failure);
    const where = ["slack", "--to", "D1", "--thread", "10.0"];
    await f.start("timer", f.id, ...where, "--seconds", "60", "--text", fallback);
    const update = () => f.call("send", f.id, ...where, "--text", "Done");
    expect((await update()).err).toContain("uncertain");
    expect((await update()).code).not.toBe(0);
    const check = await f.call("list");
    expect(check.code).not.toBe(0);
    expect(JSON.parse(check.out)).toMatchObject([{ id: f.id, state: "uncertain" }]);
    expect((await f.call("resolve", f.id)).code).not.toBe(0);
    f.worklog.close(f.id, "Checked the thread independently", Date.now());
    expect((await f.call("resolve", f.id)).code).toBe(0);
    expect(JSON.parse((await f.call("list")).out)).toEqual([]);
    expect(JSON.parse((await f.call("list", f.id)).out)).toMatchObject([{ state: "reviewed", receipt: null }]);
    expect((await update()).code).not.toBe(0);
    expect(f.posts()).toHaveLength(1);
  }
});

test("a replaced worklog item cannot take over a previous request's timer", async () => {
  using f = fixture();
  await f.start(...timer(f.id, "60"));
  const replaced = readFileSync(f.worklog.path, "utf8").replace("discord:100/200", "discord:100/300");
  writeFileSync(f.worklog.path, replaced);
  const check = await f.call("list", f.id);
  expect(check.code).not.toBe(0);
  expect(JSON.parse(check.out)).toMatchObject([{ state: "invalid" }]);
  const result = await f.call("send", f.id, "discord", "--to", "100", "--thread", "300", "--text", "wrong");
  expect(result.code).not.toBe(0);
  expect(f.posts()).toEqual([]);
});

test("bad deadlines, unsafe options and closed requests cannot arm a timer or send", async () => {
  using f = fixture();
  for (const args of [
    timer(f.id, "0"),
    timer(f.id, "NaN"),
    [...timer(f.id, "1"), "--edit", "12"],
    [...timer(f.id, "1"), "--draft", "d"],
  ]) {
    expect((await f.call(...args)).code).not.toBe(0);
  }
  f.worklog.close(f.id, "No longer needed", Date.now());
  expect((await f.call(...timer(f.id, "1"))).code).not.toBe(0);
  expect(JSON.parse((await f.call("list")).out)).toEqual([]);
  expect(f.posts()).toEqual([]);
});

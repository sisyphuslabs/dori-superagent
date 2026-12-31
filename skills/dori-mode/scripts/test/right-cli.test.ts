import { afterEach, beforeEach, expect, test } from "bun:test";
import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { leadIdle, settledBy, watchedRight } from "../src/cli-right.ts";
import { loadConfig } from "../src/config.ts";
import { machineId } from "../src/machine-name.ts";
import { depsFor, fakeClock, newWorld, withState } from "./fakes.ts";

let state: ReturnType<typeof withState>;
beforeEach(() => {
  state = withState();
  // Every request is written down, so a refused command can be shown to have made none.
  writeFileSync(
    join(state.dir, "slack.ts"),
    `import { appendFileSync } from "node:fs";
    globalThis.fetch = (async (url) => {
      const method = String(url).split("/").pop();
      appendFileSync(${JSON.stringify(join(state.dir, "calls"))}, method + "\\n");
      return Response.json({ ok: true, user_id: "U_DORI", channel: "C1", ts: "9.1", messages: [] });
    });`,
  );
});
afterEach(() => state.done());

const calls = (): string[] => {
  const file = join(state.dir, "calls");
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : [];
};

const machine = (name: "old" | "next", answerRight: unknown = "required") => {
  const home = join(state.dir, name);
  const config = join(state.dir, `${name}.json`);
  writeFileSync(config, JSON.stringify({ answerRight, stateDir: home }));
  return Object.assign(ran, { start });
  function start(...args: string[]) {
    const cli = join(import.meta.dir, "../src/cli.ts");
    return Bun.spawn([process.execPath, "--preload", join(state.dir, "slack.ts"), cli, ...args], {
      env: {
        PATH: process.env["PATH"],
        HOME: home,
        DORI_CONFIG: config,
        DORI_SLACK_TOKEN: "xoxb-fake",
        DORI_SLACK_COOKIE: "made-up",
        DORI_MACHINE_ID: (name === "old" ? "a" : "b").repeat(32),
      },
      stdout: "pipe",
      stderr: "pipe",
    });
  }
  async function ran(...args: string[]) {
    const proc = start(...args);
    const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    return { code: await proc.exited, said: (out + err).trim() };
  }
};
const post = ["send", "slack", "--to", "C1", "--text", "hello"];

test("a machine without the right sends nothing and reads nothing, by the real commands", async () => {
  const next = machine("next");
  const sent = await next(...post);
  expect([sent.code, sent.said.split("\n")]).toEqual([
    1,
    [expect.stringContaining("NO_ANSWER_RIGHT nothing was sent")],
  ]);
  expect(calls()).toEqual([]);
  const read = await next("inbound", "slack");
  expect(read.said).toContain("INBOUND_WAITING slack");
  expect(calls()).toEqual(["auth.test"]);
});

test("a draft that is refused stays a draft", async () => {
  const [old, next] = [machine("old"), machine("next")];
  const target = ["slack", "--to", "C1"];
  const change = JSON.stringify([{ key: "k", base: 0, note: "n" }]);
  const staged = await next("memory", "stage", ...target, "--text", "hello", "--changes", change);
  const id = /"id":"([^"]+)"/.exec(staged.said)?.[1] ?? `none in ${staged.said}`;
  expect((await next(...post, "--draft", id)).said).toContain("NO_ANSWER_RIGHT");
  expect((await next("memory", "status", ...target, "--draft", id)).said).toContain("staged");
  expect((await old("right")).said).toContain("only waits");
});

test("the right goes from one machine to the other through the file", async () => {
  const [old, next] = [machine("old"), machine("next")];
  await old("right", "take", "--alone");
  expect((await old(...post)).code).toBe(0);
  const name = /machine=(\S+)/.exec((await next("right")).said)?.[1] ?? "";
  expect((await old("right", "give", "my-server", "--lead-idle")).said).toContain("not a machine name");
  expect((await old("right", "give", name)).said).toContain("no leadPane");
  expect((await old("right", "give", name, "--lead-idle", "--wait", "Infinity")).said).toContain("must be a number");
  expect((await old("right", "give", name, "--lead-idle")).said).toContain("NOT_YET reading has stopped");
  expect((await old("inbound", "slack")).said).toContain("INBOUND_PAUSED");
  const given = await old("right", "give", name, "--lead-idle");
  const file = /(\S+\.json)/.exec(given.said)?.[1] ?? "";
  expect((await old(...post)).said).toContain(`it went to ${name}`);
  expect(await next("right", "take", file)).toEqual({ code: 0, said: "TAKEN this machine answers" });
  expect((await next(...post)).code).toBe(0);
  expect(calls().filter((method) => method === "chat.postMessage")).toHaveLength(2);
});

test("a setting that is not understood stops the command, it does not switch the check off", async () => {
  const result = await machine("old", true)(...post);
  expect([result.code, calls()]).toEqual([1, []]);
  expect(result.said).toContain("invalid answerRight");
});

/** What a running command prints, up to the line that holds `until`; `then` runs once `first` was printed. */
const watch = async (
  proc: ReturnType<ReturnType<typeof machine>["start"]>,
  until: string,
  first = "",
  then = () => {},
) => {
  let said = "";
  let told = false;
  for await (const chunk of proc.stdout) {
    said += new TextDecoder().decode(chunk);
    if (!told && said.includes(first)) then();
    told ||= said.includes(first);
    if (said.includes(until)) break;
  }
  proc.kill();
  return said;
};

test("a watch that runs already notices the setting", async () => {
  const proc = machine("old", undefined).start("inbound", "slack", "--loop", "0.001");
  const said = await watch(proc, "INBOUND_WAITING slack", "INBOUND_READY", () => void machine("old"));
  expect(said).toContain("INBOUND_WAITING slack");
});

test("a file that is not a whole hand-over is refused in one line, and nothing changes", async () => {
  const next = machine("next");
  const file = join(state.dir, "cut.json");
  for (const text of [
    '{"to":"',
    "null",
    '{"to":"x","epoch":1,"threads":{}}',
    '{"to":"x","epoch":1,"threads":[{"channel":"C1"}]}',
  ]) {
    writeFileSync(file, text);
    const { code, said } = await next("right", "take", file);
    expect([code, said.split("\n").length]).toEqual([1, 1]);
    expect(said).toContain("hand-over");
  }
  expect((await next("right", "take", file, "--alone")).said).toContain("either the hand-over file or --alone");
  expect(existsSync(join(state.dir, "next", "slack-threads.json"))).toBe(false);
});

test("presence on a machine without the right opens nothing and says so", async () => {
  const said = await watch(machine("next").start("presence", "slack"), "PRESENCE slack");
  expect(said).toContain("PRESENCE slack waiting: this machine does not answer");
  expect(calls()).toEqual([]);
});

test("the hand-over waits for the lead's own pane", async () => {
  const world = newWorld();
  world.panes.push({ pane_id: "w2:p1", workspace_id: "w2", agent: "omo", agent_status: "working" });
  const deps = depsFor(world, fakeClock(0), state.dir, { leadPane: "w2:p1" });
  const settled = settledBy(leadIdle({ config: deps.config, deps }), deps.clock);
  expect(await settled()).toBe(false);
  for (const pane of world.panes) pane.agent_status = "idle";
  expect(await settled()).toBe(true);
});

test("a config that breaks stops only a watch that needs the right", async () => {
  const file = join(state.dir, "config.json");
  const { DORI_CONFIG, DORI_MACHINE_ID } = process.env;
  Object.assign(process.env, { DORI_CONFIG: file, DORI_MACHINE_ID: "a".repeat(32) });
  try {
    writeFileSync(file, "{}");
    const watched = watchedRight(await loadConfig());
    writeFileSync(file, "{");
    expect(await watched.now()).toBeUndefined();
    writeFileSync(file, JSON.stringify({ answerRight: "required", stateDir: state.dir }));
    expect((await watched.now())?.holds()).toBe(false);
    writeFileSync(file, "{");
    await expect(watched.now()).rejects.toThrow();
    rmSync(file);
    await expect(watched.now()).rejects.toThrow("is not there");
  } finally {
    for (const [name, was] of Object.entries({ DORI_CONFIG, DORI_MACHINE_ID }))
      if (was === undefined) delete process.env[name];
      else process.env[name] = was;
  }
});

test("the right is taken also when the whole state folder was copied after give, and only once", async () => {
  const [old, next] = [machine("old"), machine("next")];
  const [here, there] = [join(state.dir, "old"), join(state.dir, "next")];
  const name = /machine=(\S+)/.exec((await next("right")).said)?.[1] ?? "";
  await old("right", "take", "--alone");
  await old("right", "give", name, "--lead-idle");
  await old("right", "give", name, "--lead-idle");
  cpSync(here, there, { recursive: true });
  const file = join(there, `answer-right-to-${name}.json`);
  expect(await next("right", "take", file)).toEqual({ code: 0, said: "TAKEN this machine answers" });
  expect((await old(...post)).said).toContain("NO_ANSWER_RIGHT");
  await next("right", "drop");
  expect((await next("right", "take", file)).said).toContain("old one");
});

test("a system without the lock this needs is told so", () => {
  expect(() => machineId("win32")).toThrow("needs Linux or macOS, not win32");
});

import { expect, test } from "bun:test";

import { type Runner, runtimesFor } from "../src/run.ts";
import { procTable, resolveSession } from "../src/session-id.ts";
import { hcAnswer, hcTerm } from "./hc-runner.ts";

const P1 = { runtime: "herdr", id: "w:p1" } as const;

test("the session id is read from --session, then a child's environment, then the session file made at start", async () => {
  const info = JSON.stringify({ result: { pane: { pane_id: "w:p1", agent: "omo" }, process_info: { shell_pid: 10 } } });
  const fake = (extra: Record<string, string>) => async (argv: readonly string[]) => {
    const line = argv.join(" ");
    if (/^herdr pane (process-info|get)/.test(line)) return { code: 0, out: info, err: "" };
    const hit = Object.entries(extra).find(([k]) => line.startsWith(k));
    return { code: hit ? 0 : 1, out: hit?.[1] ?? "", err: "" };
  };
  const table = [
    { pid: 10, ppid: 1, cmd: "zsh" },
    { pid: 11, ppid: 10, cmd: "/bin/bun /x/senpi/dist/bundle/cli.js --extension /x/plugin" },
    { pid: 12, ppid: 11, cmd: "bun /x/mcp/cli.js mcp" },
  ];
  const flagged = [
    { pid: 10, ppid: 1, cmd: "zsh" },
    { pid: 11, ppid: 10, cmd: "omo --session 01a0e129-23ce-7329-bbd1-fc0c1e7a6b8b" },
  ];
  expect((await resolveSession(P1, "/repo", flagged, { run: fake({}), sessionsDir: "/s" })).via).toBe("argv");
  expect(
    (
      await resolveSession(P1, "/repo", table, {
        run: fake({ "ps eww -o command= -p 12": "bun mcp PI_SESSION_ID=01a11440-ee81-7f90-b2ed-dcc7d51a0adf X=1" }),
        sessionsDir: "/s",
      })
    ).id,
  ).toBe("01a11440-ee81-7f90-b2ed-dcc7d51a0adf");
  const listDir = () => [
    "2026-01-01T09-00-00-000Z_01a10000-0000-7000-8000-000000000000.jsonl",
    "2026-01-01T12-00-02-113Z_01a11440-ee81-7f90-b2ed-dcc7d51a0adf.jsonl",
  ];
  const byStart = await resolveSession(P1, "/repo", table, {
    run: fake({ "ps eww": "bun mcp X=1", "env LC_ALL=C ps -o lstart=": "Thu Jan  1 12:00:01 2026 GMT" }),
    sessionsDir: "/s",
    listDir,
  });
  expect(byStart).toEqual({ id: "01a11440-ee81-7f90-b2ed-dcc7d51a0adf", via: "start-time", pid: 11 });
});

test.each(["월 12월 28 13:46:40 2026", "2026년 12월 28일 월요일 13시 46분 40초"])(
  "the session is found by its start time where ps answers %s",
  async (korean) => {
    const id = "01a11440-ee81-7f90-b2ed-dcc7d51a0adf";
    const run: Runner = async (argv) => {
      if (argv[0] === "herdr")
        return { code: 0, out: JSON.stringify({ result: { pane: {}, process_info: { shell_pid: 10 } } }), err: "" };
      if (!argv.includes("lstart=")) return { code: 1, out: "", err: "" };
      return { code: 0, out: argv.includes("LC_ALL=C") ? "Mon Dec 28 13:46:40 2026" : korean, err: "" };
    };
    const at = new Date("Mon Dec 28 13:46:41 2026").toISOString().replace(/[:.]/g, "-");
    const table = [
      { pid: 10, ppid: 1, cmd: "zsh" },
      { pid: 11, ppid: 10, cmd: "omo" },
    ];
    const hit = await resolveSession(P1, "/repo", table, {
      run,
      sessionsDir: "/s",
      listDir: () => [`${at}_${id}.jsonl`],
    });
    expect(hit).toEqual({ id, via: "start-time", pid: 11 });
  },
);

test("a long command line is read whole when COLUMNS is in the environment", async () => {
  const last = "01a0e129-23ce-7329-bbd1-fc0c1e7a6b8b";
  const agent = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1e6)", "x".repeat(200), last]);
  const narrow: Runner = async (argv) => {
    const p = Bun.spawn([...argv], { env: { ...process.env, COLUMNS: "80" } });
    const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
    return { code, out, err: "" };
  };
  try {
    expect((await procTable(narrow)).find((p) => p.pid === agent.pid)?.cmd).toEndWith(last);
  } finally {
    agent.kill();
    await agent.exited;
  }
});

test("an agent run directly as the session's program is the root itself, found on hc as on herdr", async () => {
  const world = { terminals: { t1: hcTerm({ pid: 900 }) } };
  const run = async (argv: readonly string[]) =>
    argv[0] === "hc" ? hcAnswer(world, argv) : { code: 1, out: "", err: "" };
  const table = [{ pid: 900, ppid: 1, cmd: "omo --session 01a0e129-23ce-7329-bbd1-fc0c1e7a6b8b" }];
  const rts = runtimesFor({ runtime: "hc" }, {}, run);
  const hit = await resolveSession({ runtime: "hc", id: "t1" }, "/repo", table, { run, sessionsDir: "/s", rts });
  expect(hit).toEqual({ id: "01a0e129-23ce-7329-bbd1-fc0c1e7a6b8b", via: "argv", pid: 900 });
});

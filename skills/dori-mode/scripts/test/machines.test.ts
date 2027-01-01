import { afterEach, beforeEach, expect, test } from "bun:test";
import { defaultConfig } from "../src/config.ts";
import { launchReport } from "../src/machines.ts";
import type { Ran, Runner } from "../src/run.ts";

const guard = defaultConfig("/home/test").guard;
const runtime = process.env["DORI_RUNTIME"];
beforeEach(() => {
  process.env["DORI_RUNTIME"] = "hc";
});
afterEach(() => {
  if (runtime === undefined) delete process.env["DORI_RUNTIME"];
  else process.env["DORI_RUNTIME"] = runtime;
});

const ok = (out: string): Ran => ({ code: 0, out, err: "" });
const failed = { code: 1, out: "", err: "not available" };
const hold = "HOLD memory free 10% < 20%";
const none = "PROPOSE none: no connected machine is known to have room";
const cores = ["getconf", "_NPROCESSORS_ONLN"];
const prefix = ["hc", "exec", "--on", "box", "--timeout", "10", "--"];

const host = (names = ["box"], replies: Record<string, Ran> = {}) => {
  const calls: string[][] = [];
  const timeouts: (number | undefined)[] = [];
  const run: Runner = async (argv, opts) => {
    calls.push([...argv]);
    const remote = argv[1] === "exec";
    if (remote) timeouts.push(opts?.timeoutMs);
    const cmd = remote ? argv.slice(7) : argv;
    const reply = replies[remote ? `${argv[3]} ${cmd[0]}` : cmd.join(" ")];
    if (reply) return reply;
    if (argv[2] === "machine") return ok(JSON.stringify({ machines: names.map((name) => ({ name })) }));
    if (argv[2] === "ls") return ok('{"terminals":[]}');
    switch (cmd[0]) {
      case "getconf":
        return ok("4");
      case "sysctl":
        return ok("{ 2.0 1.0 1.0 }");
      case "memory_pressure":
        return ok(`free percentage: ${remote ? 40 : 10}%`);
      case "df":
        return ok("/dev/x 200000000 1000 104857600 1% /");
      default:
        return failed;
    }
  };
  return { run, calls, timeouts };
};

test("HOLD proposes the most free memory, listing sessions once locally and once for both machines", async () => {
  const { run, calls } = host(["vps", "mini-a"], {
    "mini-a memory_pressure": ok("free percentage: 70%"),
    "hc --json ls": ok(
      '{"terminals":[{"state":"live","address":"vps/t7"},{"state":"finished","address":"mini-a/t8"},{"state":"live","address":"vps2/t9"}]}',
    ),
  });
  expect(await launchReport(run, guard, true)).toEqual({
    exitCode: 4,
    lines: [
      hold,
      "MACHINE vps room: load 0.5 per core, memory 40% free, disk 100 GB free, 1 sessions",
      "MACHINE mini-a room: load 0.5 per core, memory 70% free, disk 100 GB free, 0 sessions",
      "PROPOSE mini-a: memory 70% free, load 0.5 per core; ask the owner before any work goes there",
    ],
  });
  expect(calls.filter((a) => a[2] === "ls")).toEqual([
    ["hc", "--json", "ls"],
    ["hc", "--json", "ls"],
  ]);
  expect(
    calls
      .filter((a) => a[1] === "exec")
      .slice(0, 2)
      .map((a) => a[7]),
  ).toEqual(["getconf", "getconf"]);
});

test("equal free memory keeps the first machine listed", async () => {
  const { run } = host(["vps", "box"]);
  expect((await launchReport(run, guard, true)).lines.at(-1)).toStartWith("PROPOSE vps:");
});

test("room here lists the machines but never proposes a move", async () => {
  const { run } = host(["box"], { "memory_pressure -Q": ok("free percentage: 55%") });
  expect(await launchReport(run, guard, true)).toEqual({
    exitCode: 0,
    lines: ["CAN_LAUNCH", "MACHINE box room: load 0.5 per core, memory 40% free, disk 100 GB free, 0 sessions"],
  });
});

test("without --machines only the original local probes run", async () => {
  const { run, calls } = host();
  expect(await launchReport(run, guard, false)).toEqual({ lines: [hold], exitCode: 4 });
  expect(calls).toEqual([
    ["sysctl", "-n", "vm.loadavg"],
    ["memory_pressure", "-Q"],
    ["df", "-k", "/"],
    ["sysctl", "-n", "vm.swapusage"],
    ["hc", "--json", "ls"],
  ]);
});

test.each([failed, ok("0"), ok("1.5"), ok("4 cores")])(
  "a failed or invalid core count stops after one call: %p",
  async (reply) => {
    const { run, calls } = host(["box"], { "box getconf": reply });
    expect((await launchReport(run, guard, true)).lines).toEqual([hold, "MACHINE box no answer", none]);
    expect(calls.filter((a) => a[1] === "exec")).toEqual([[...prefix, ...cores]]);
  },
);

test.each(["memory_pressure", "sysctl", "df"])("unreadable %s never looks like room", async (cmd) => {
  const { run } = host(["box"], { [`box ${cmd}`]: ok("") });
  expect((await launchReport(run, guard, true)).lines).toEqual([hold, "MACHINE box no answer", none]);
});

test("load of one per core holds even with plenty of memory", async () => {
  const { run } = host(["box"], { "box sysctl": ok("4.0") });
  expect((await launchReport(run, guard, true)).lines).toEqual([
    hold,
    "MACHINE box full: load 1.0 per core >= 1; load 1.0 per core, memory 40% free, disk 100 GB free, 0 sessions",
    none,
  ]);
});

test("a failed session list holds alongside the configured disk threshold", async () => {
  const { run } = host(["box"], { "hc --json ls": failed });
  expect((await launchReport(run, { ...guard, diskFreeMinGb: 120 }, true)).lines.slice(1)).toEqual([
    "MACHINE box full: disk free 100 GB < 120 GB | session count unknown; load 0.5 per core, memory 40% free, disk 100 GB free, sessions unknown",
    none,
  ]);
});

test("an empty list means none connected", async () => {
  expect((await launchReport(host([]).run, guard, true)).lines).toEqual([hold, "MACHINE none connected", none]);
});

test.each([failed, ok("{"), ok("{}")])("an unreadable machine list is not an empty list: %p", async (reply) => {
  const { run } = host([], { "hc --json machine ls": reply });
  expect(await launchReport(run, guard, true)).toEqual({
    exitCode: 4,
    lines: [hold, expect.stringMatching(/^MACHINE none readable: .+$/), none],
  });
});

test("remote commands are bounded reads only, including the Linux fallbacks", async () => {
  const { run, calls, timeouts } = host(["box"], {
    "box sysctl": failed,
    "box memory_pressure": failed,
    "box cat": ok("2.0 1.0 1.0\nMemTotal: 100 kB\nMemAvailable: 60 kB"),
  });
  expect((await launchReport(run, guard, true)).lines[1]).toStartWith("MACHINE box room:");
  expect(calls.slice(5)).toEqual([
    ["hc", "--json", "machine", "ls"],
    ["hc", "--json", "ls"],
    ...[
      cores,
      ["sysctl", "-n", "vm.loadavg"],
      ["cat", "/proc/loadavg"],
      ["memory_pressure", "-Q"],
      ["cat", "/proc/meminfo"],
      ["df", "-k", "/"],
    ].map((cmd) => [...prefix, ...cmd]),
  ]);
  expect(timeouts).toEqual(Array(6).fill(15_000));
});

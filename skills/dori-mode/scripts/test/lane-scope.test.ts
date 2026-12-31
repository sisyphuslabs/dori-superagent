import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";

import { loadConfig } from "../src/config.ts";
import { claimDone, closeLane, watchTick } from "../src/done-flow.ts";
import { launchLane } from "../src/launch.ts";
import type { Runner } from "../src/run.ts";
import { depsFor, fakeClock, hcSent, newWorld, withState } from "./fakes.ts";

let state: ReturnType<typeof withState>;
beforeEach(() => {
  state = withState();
});
afterEach(() => state.done());

const limits = { memoryMaxGb: 0.25, cpuWeight: 80 };
for (const bad of [{ ...limits, memoryMaxGb: 0 }, { ...limits, cpuWeight: 10001 }, { memoryMaxGb: 1 }]) {
  test(`refuse invalid lane limits ${JSON.stringify(bad)}`, async () => {
    const file = join(state.dir, "config.json");
    await Bun.write(file, JSON.stringify({ laneScope: bad }));
    await expect(loadConfig(file)).rejects.toThrow("laneScope");
  });
}

const setup = async () => {
  const world = newWorld();
  const base = depsFor(world, fakeClock(0), state.dir, {
    runtime: "hc",
    agentCommand: ["agent", "two words"],
    startupWaitSeconds: 0,
    laneScope: limits,
  });
  const brief = join(state.dir, "brief");
  await Bun.write(brief, "# work");
  const input = { key: "one-two", brief, title: "test", done: "closed acme/app#2" };
  return { world, base, input };
};

test("launch warns and keeps the original command without a user manager", async () => {
  const { world, base, input } = await setup();
  const result = await launchLane(base, input);
  expect(result.warnings).toHaveLength(1);
  expect(hcSent(world)).toEqual(["agent 'two words'"]);
  expect(result.lane.slice).toBeUndefined();
});

test.if(process.platform === "linux")("a rejected slice limit never starts an unlimited agent", async () => {
  const { world, base, input } = await setup();
  const run: Runner = async (argv) => {
    if (argv[0] === "systemd-run" || argv.includes("start")) return { code: 0, out: "", err: "" };
    return base.run(argv);
  };
  await expect(launchLane({ ...base, run }, input)).rejects.toThrow("set-property");
  expect(hcSent(world)).toEqual([]);
});

test.if(process.platform === "linux")("watch records a kill once, not pressure, before any done claim", async () => {
  const { base: deps, input, world } = await setup();
  const events = join(state.dir, "memory.events");
  const slice = { unit: "dori-lanes-abc.slice", events };
  await deps.registry.write({ ...input, openedAt: new Date(0).toISOString(), thread: "none", slice });
  await Bun.write(events, "oom 2\noom_kill 0\n");
  expect(await watchTick(deps)).toEqual([]);
  await Bun.write(events, "oom 3\noom_kill 1\n");
  expect(await watchTick(deps)).toEqual(["LANE_OOM one-two the kernel ended a process at the lane's memory limit"]);
  expect((await deps.registry.read(input.key))?.reason).toBe("memory limit");
  // The agent may well live on: nothing of the lane is stopped.
  expect(world.calls.filter(([cmd]) => cmd === "systemctl")).toEqual([]);
  expect(await watchTick(deps)).toEqual([]);
});

test.if(process.platform === "linux")("close stops both a restarted worker and the recorded slice", async () => {
  const { base, world, input } = await setup();
  const { lane } = await launchLane(base, input);
  const slice = { unit: "dori-lanes-abc.slice", events: join(state.dir, "memory.events") };
  const cleanup: string[][] = [];
  const signals: string[][] = [];
  const run: Runner = async (argv) => {
    if (argv[0] === "ps") {
      const out =
        argv[1] === "eww"
          ? "bash HC_TERMINAL_ID=t1"
          : world.terminals["t1"]
            ? "900 1 bash\n901 900 agent\n902 901 worker"
            : "902 1 worker";
      return { code: 0, out, err: "" };
    }
    if (argv[0] === "kill") {
      signals.push([...argv]);
      return { code: 0, out: "", err: "" };
    }
    if (argv[0] === "systemctl" && !world.terminals["t1"]) {
      cleanup.push([...argv]);
      return { code: 0, out: "", err: "" };
    }
    return base.run(argv);
  };
  await closeLane({ ...base, run }, { ...lane, slice }, "done");
  expect(cleanup).toEqual([
    ["systemctl", "--user", "stop", slice.unit],
    ["systemctl", "--user", "revert", slice.unit],
  ]);
  expect(signals).toEqual([["kill", "-TERM", "902"]]);
});

test.if(process.platform === "linux")("watch keeps a claim made while an earlier lane settles", async () => {
  const { base, input } = await setup();
  const record = { ...input, openedAt: new Date(0).toISOString(), thread: "none" };
  await base.registry.write(record);
  await base.registry.write({ ...record, key: "another" });
  // Use the registry's own order, not a filesystem ordering assumption.
  const [first, second] = await base.registry.open();
  if (!first || !second) throw new Error("missing fixture lanes");
  const events = join(state.dir, "memory.events");
  await Bun.write(events, "oom 1\noom_kill 1\n");
  const next = { ...second, slice: { unit: "dori-lanes-abc.slice", events } };
  await base.registry.write(next);
  await claimDone(base, first, "first");
  const clock = fakeClock(360_000);
  let claimed = false;
  const run: Runner = async (argv) => {
    if (!claimed && argv[0] === "git") {
      claimed = true;
      await claimDone({ ...base, clock }, next, "new claim");
    }
    return base.run(argv);
  };
  const lines = await watchTick({ ...base, clock, run });
  expect(lines).toContain(`LANE_DONE_CLAIMED ${next.key} - new claim`);
  expect(await base.registry.read(next.key)).toMatchObject({
    status: "done-claimed",
    reason: "memory limit",
    claim: { evidence: "new claim", emitted: true },
  });
});

test.if(process.platform === "linux")("a kill without local OOM reports shared pressure", async () => {
  const { base, input } = await setup();
  const events = join(state.dir, "memory.events");
  await Bun.write(events, "oom 0\noom_kill 1\n");
  const slice = { unit: "dori-lanes-abc.slice", events };
  await base.registry.write({ ...input, openedAt: new Date(0).toISOString(), thread: "none", slice });
  expect(await watchTick(base)).toEqual(["LANE_OOM one-two the kernel ended a process at a shared memory limit"]);
  expect((await base.registry.read(input.key))?.reason).toBe("shared memory limit");
});

const scoped = async (choom: boolean, failure = "") => {
  const { base, input, world } = await setup();
  const properties: string[][] = [];
  const run: Runner = async (argv) => {
    const ok = (out = "") => ({ code: 0, out, err: "" });
    if (argv[0] === "systemd-run") {
      if (failure === "probe") return { code: 124, out: "", err: "manager busy" };
      if (failure === "policy" && argv.includes("OOMPolicy=continue"))
        return { code: 1, out: "", err: "Unknown assignment: OOMPolicy" };
      return ok(choom ? "/usr/bin/choom" : "");
    }
    if (argv[0] === "systemctl") {
      if (argv.includes("--property=ActiveState")) return ok("ActiveState=inactive\nLoadState=loaded");
      if (argv.includes("stop")) return { code: 1, out: "", err: "rollback failed" };
      if (argv.includes("revert")) return { code: 1, out: "", err: "revert failed" };
      if (failure === "start" && argv.includes("start")) return { code: 124, out: "", err: "timeout" };
      if (argv.includes("set-property")) properties.push([...argv]);
      if (argv.includes("show")) {
        const group = `/dori.slice/dori-lanes.slice/${argv.at(-1)}`;
        await Bun.write(join(state.dir, group, "memory.events"), "oom 0\noom_kill 0\n");
        return ok(group);
      }
      return ok();
    }
    if (failure === "create" && argv[0] === "hc" && argv.includes("run"))
      return { code: 1, out: "", err: "terminal unavailable" };
    return base.run(argv);
  };
  const env = { XDG_RUNTIME_DIR: state.dir, DBUS_SESSION_BUS_ADDRESS: `unix:path=${state.dir}/bus` };
  const deps = { ...base, run, env, cgroupRoot: state.dir };
  if (failure === "register")
    base.registry.write = async () => {
      throw new Error("registration failed");
    };
  await launchLane(deps, input);
  return { world, properties, lane: await base.registry.read(input.key) };
};

for (const choom of [true, false]) {
  test.if(process.platform === "linux")(`launch limits the saved slice with choom available: ${choom}`, async () => {
    const { world, properties, lane } = await scoped(choom);
    const unit = lane?.slice?.unit;
    if (!unit) throw new Error("no slice saved");
    expect(unit).toMatch(/^dori-lanes-[a-f0-9]+\.slice$/);
    expect(lane?.slice).toEqual({
      unit,
      events: join(state.dir, "dori.slice", "dori-lanes.slice", unit, "memory.events"),
    });
    expect(properties).toEqual([
      ["systemctl", "--user", "set-property", "dori-lanes.slice", "MemoryMax=85%"],
      ["systemctl", "--user", "set-property", unit, "MemoryMax=268435456", "MemorySwapMax=0", "CPUWeight=80"],
    ]);
    const agent = choom ? "choom -n 500 -- agent" : "agent";
    const create = world.calls.find((args) => args[0] === "hc" && args.includes("run"));
    expect(create).toContain(`XDG_RUNTIME_DIR=${state.dir}`);
    expect(create).toContain(`DBUS_SESSION_BUS_ADDRESS=unix:path=${state.dir}/bus`);
    expect(hcSent(world)).toEqual([
      `systemd-run --user --scope --quiet --collect --slice=${unit} -p TimeoutStopSec=10s -p OOMPolicy=continue -- ${agent} 'two words'`,
    ]);
  });
}

test.if(process.platform === "linux")("a rejected OOMPolicy keeps the scope and its stop timeout", async () => {
  const { lane, world } = await scoped(false, "policy");
  expect(hcSent(world)).toEqual([
    `systemd-run --user --scope --quiet --collect --slice=${lane?.slice?.unit} -p TimeoutStopSec=10s -- agent 'two words'`,
  ]);
});

test.if(process.platform === "linux")("a timed out scope probe refuses an unlimited launch", async () => {
  await expect(scoped(false, "probe")).rejects.toThrow(/timed out.*manager busy/);
});

for (const failure of ["start", "create", "register"]) {
  test.if(process.platform === "linux")(`launch reports cleanup when ${failure} fails`, async () => {
    await expect(scoped(false, failure)).rejects.toThrow(
      /(timeout|terminal unavailable|registration failed).*rollback failed.*revert failed/,
    );
  });
}

test.if(process.platform === "linux")("a lane closes when its terminal and its slice are already gone", async () => {
  const { base, world, input } = await setup();
  const { lane } = await launchLane(base, input);
  delete world.terminals["t1"];
  const slice = { unit: "dori-lanes-abc.slice", events: join(state.dir, "memory.events") };
  const run: Runner = async (argv) => {
    if (argv.includes("stop")) return { code: 5, out: "", err: "Unit not loaded." };
    if (argv.includes("show")) return { code: 0, out: "LoadState=not-found", err: "" };
    if (argv.includes("revert")) return { code: 0, out: "", err: "" };
    return base.run(argv);
  };
  await closeLane({ ...base, run }, { ...lane, slice }, "done");
  const closed = await base.registry.read(input.key);
  expect(closed?.status).toBe("closed");
  expect(closed?.receipt).toMatchObject({
    cleanup: expect.arrayContaining([`${slice.unit} not stopped: Unit not loaded.`]),
  });
});

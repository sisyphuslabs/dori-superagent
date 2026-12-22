import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Args } from "../src/cli-args.ts";
import { runFleet } from "../src/cli-fleet.ts";
import {
  addMachine,
  listMachines,
  pickMachine,
  probeFleet,
  removeMachine,
  type FleetMachine,
  type MachineProbe,
  type PickResult,
} from "../src/fleet.ts";
import { startLane } from "../src/lanes.ts";
import { Refusal } from "../src/refusal.ts";
import type { ExecResult } from "../src/runtime/exec.ts";
import { World, href } from "./fake.ts";
import { captureIo } from "./inbox-setup.ts";

function barrier(count: number) {
  let arrived = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  let release!: () => void;
  const gate = new Promise<void>((res) => {
    release = res;
  });
  return {
    get maxInFlight() {
      return maxInFlight;
    },
    async enter<T>(run: () => Promise<T>): Promise<T> {
      maxInFlight = Math.max(maxInFlight, ++inFlight);
      if (++arrived >= count) release();
      await gate;
      try {
        return await run();
      } finally {
        inFlight -= 1;
      }
    },
  };
}

function fleetArgs(pos: string[], flags: Record<string, string | readonly string[]> = {}): Args {
  const map = new Map<string, string[]>();
  for (const [k, v] of Object.entries(flags)) map.set(k, Array.isArray(v) ? [...v] : [v as string]);
  return { pos: ["fleet", ...pos], flags: map };
}

function setupWorld(hcExec?: (machine: string, argv: readonly string[]) => Promise<ExecResult>) {
  const w = new World();
  if (hcExec) {
    const base = w.exec;
    w.exec = async (cmd, argv, options) =>
      cmd === "hc" && argv[0] === "exec" && argv[1] === "--on" ? hcExec(argv[2] ?? "", argv) : base(cmd, argv, options);
  }
  const d = w.deps();
  w.addPane("w1:p1", "idle");
  d.store.setRole("lead", href("w1:p1"));
  return { w, d };
}

describe("fleet CRUD and validation", () => {
  test("adds, upserts, lists sorted, removes, and rejects invalid inputs", () => {
    const { d } = setupWorld();
    const root = d.store.root;
    expect(listMachines(root)).toEqual([]);

    const m2 = addMachine(root, {
      name: "mini-2",
      maxLanes: 4,
      minMemFreePct: 20,
      maxLoad: 6,
      tags: ["mac", "ci", "mac"],
    });
    const m1 = addMachine(root, { name: "local-1", kind: "local", tags: ["local"] });
    expect(m2).toMatchObject({ name: "mini-2", kind: "hc", maxLoad: 6, minMemFreePct: 20, maxLanes: 4, enabled: true });
    expect(m2.tags).toEqual(["mac", "ci"]);
    expect(listMachines(root).map((m) => m.name)).toEqual(["local-1", "mini-2"]);
    expect(m1.enabled).toBe(true);

    const updated = addMachine(root, { name: "mini-2", maxLanes: 2, minMemFreePct: 15, enabled: false });
    expect(updated).toMatchObject({ maxLanes: 2, enabled: false });
    expect(removeMachine(root, "mini-2").name).toBe("mini-2");
    expect(listMachines(root).map((m) => m.name)).toEqual(["local-1"]);

    for (const bad of [
      () => removeMachine(root, "missing"),
      () => addMachine(root, { name: "../escape" }),
      () => addMachine(root, { name: "UPPER" }),
      () => addMachine(root, { name: "bad-mem", minMemFreePct: -1 }),
      () => addMachine(root, { name: "bad-mem", minMemFreePct: 101 }),
      () => addMachine(root, { name: "bad-lanes", maxLanes: 0 }),
      () => addMachine(root, { name: "bad-lanes", maxLanes: 1.5 }),
      () => addMachine(root, { name: "bad-load", maxLoad: 0 }),
    ]) {
      expect(bad).toThrow(Refusal);
    }
  });
});

describe("fleet probing, concurrency, and eligibility", () => {
  test("probes local + remote machines in parallel, degrades offline gracefully, and filters by tag", async () => {
    const sync = barrier(2);
    const { w, d } = setupWorld(async (machine, argv) => {
      expect(argv.slice(0, 6)).toEqual(["exec", "--on", machine, "--timeout", "10", "--"]);
      if (machine === "remote-a") {
        return sync.enter(async () => ({
          code: 0,
          stdout: 'banner line\n{"load1":2.0,"cores":8,"memFreePct":45,"activeLanes":1}\n',
          stderr: "",
        }));
      }
      if (machine === "remote-b") {
        return sync.enter(async () => ({ code: 1, stdout: "", stderr: "connection refused\n" }));
      }
      if (machine === "remote-bad-json") return { code: 0, stdout: "not json", stderr: "" };
      throw new Error("socket reset");
    });

    w.host = { load1: 1.0, cores: 4, memFreePct: 60 };
    const brief = join(d.store.root, "brief.md");
    writeFileSync(brief, "Run fleet check.");
    await startLane(d, "active-lane", brief, { group: "w1", cwd: d.store.root });

    addMachine(d.store.root, { name: "local-box", kind: "local", maxLanes: 3, minMemFreePct: 10, tags: ["mac"] });
    addMachine(d.store.root, { name: "remote-a", maxLanes: 4, minMemFreePct: 20, tags: ["mac", "gpu"] });
    addMachine(d.store.root, { name: "remote-b", maxLanes: 4, minMemFreePct: 20, tags: ["mac"] });
    addMachine(d.store.root, { name: "remote-bad-json", maxLanes: 2, minMemFreePct: 10, tags: ["linux"] });
    addMachine(d.store.root, { name: "remote-throws", maxLanes: 2, minMemFreePct: 10, tags: ["linux"] });
    addMachine(d.store.root, { name: "disabled-box", enabled: false, tags: ["mac"] });

    const all = await probeFleet(d);
    expect(sync.maxInFlight).toBe(2);
    expect(all.map((p) => p.name)).toEqual(["local-box", "remote-a", "remote-b", "remote-bad-json", "remote-throws"]);
    expect(all[0]).toMatchObject({ online: true, eligible: true, load1: 1, cores: 4, memFreePct: 60, activeLanes: 1 });
    expect(all[1]).toMatchObject({ online: true, eligible: true, load1: 2, cores: 8, memFreePct: 45, activeLanes: 1 });
    expect(all[2]).toMatchObject({ online: false, eligible: false, reason: "offline: connection refused" });
    expect(all[3]).toMatchObject({ online: false, eligible: false, reason: "offline: invalid probe JSON" });
    expect(all[4]).toMatchObject({ online: false, eligible: false, reason: "offline: socket reset" });
    expect((await probeFleet(d, { tag: "gpu" })).map((p) => p.name)).toEqual(["remote-a"]);
  });

  test("enforces eligibility limits and deterministic tie-breaking", async () => {
    const { d } = setupWorld(async (machine) => {
      const m =
        machine === "hot"
          ? { load1: 5.5, cores: 8, memFreePct: 50, activeLanes: 0 }
          : machine === "lowmem"
            ? { load1: 1, cores: 8, memFreePct: 9, activeLanes: 0 }
            : { load1: 1, cores: 8, memFreePct: 50, activeLanes: 2 };
      return { code: 0, stdout: JSON.stringify(m), stderr: "" };
    });
    addMachine(d.store.root, { name: "hot", maxLoad: 4, minMemFreePct: 10, maxLanes: 3 });
    addMachine(d.store.root, { name: "lowmem", minMemFreePct: 10, maxLanes: 3 });
    addMachine(d.store.root, { name: "full", minMemFreePct: 10, maxLanes: 2 });
    const probes = await probeFleet(d);
    expect(probes.every((p) => p.online && !p.eligible)).toBe(true);
    expect(probes.find((p) => p.name === "hot")?.reason).toContain("high load");
    expect(probes.find((p) => p.name === "lowmem")?.reason).toContain("low mem");
    expect(probes.find((p) => p.name === "full")?.reason).toContain("lanes full");

    const none = pickMachine(probes);
    expect(none.ok).toBe(false);
    if (!none.ok) {
      expect(none.reason).toContain("hot: high load");
      expect(none.reason).toContain("lowmem: low mem");
      expect(none.reason).toContain("full: lanes full");
    }

    const mk = (over: Partial<MachineProbe> & { name: string }): MachineProbe => ({
      kind: "hc",
      online: true,
      eligible: true,
      load1: 2,
      cores: 8,
      memFreePct: 50,
      activeLanes: 1,
      maxLanes: 4,
      tags: [],
      ...over,
    });
    const picked1 = pickMachine([
      mk({ name: "b-node", load1: 4, cores: 8, activeLanes: 0, memFreePct: 80 }),
      mk({ name: "a-node", load1: 2, cores: 8, activeLanes: 2, memFreePct: 40 }),
    ]);
    expect(picked1.ok && picked1.machine.name).toBe("a-node");

    // Equal load ratio (0.25): lowest activeLanes, then highest memFreePct, then lexical name.
    const picked2 = pickMachine([
      mk({ name: "z-node", load1: 2, cores: 8, activeLanes: 2, memFreePct: 90 }),
      mk({ name: "m-node", load1: 1, cores: 4, activeLanes: 1, memFreePct: 40 }),
      mk({ name: "c-node", load1: 2, cores: 8, activeLanes: 1, memFreePct: 60 }),
      mk({ name: "b-node", load1: 2, cores: 8, activeLanes: 1, memFreePct: 60 }),
    ]);
    expect(picked2.ok && picked2.machine.name).toBe("b-node");
  });
});

describe("runFleet CLI", () => {
  test("supports add, list, probe, pick, remove with text and --json, and refuses failures", async () => {
    const { w, d } = setupWorld(async (machine) =>
      machine === "mini-2"
        ? { code: 0, stdout: '{"load1":1.0,"cores":8,"memFreePct":70,"activeLanes":0}', stderr: "" }
        : { code: 1, stdout: "", stderr: "unreachable" },
    );
    w.host = { load1: 3.0, cores: 4, memFreePct: 50 };
    const run = (pos: string[], flags: Record<string, string | readonly string[]> = {}) =>
      captureIo(() => runFleet(d, fleetArgs(pos, flags), pos[0]));

    const addLocal = await run(["add", "local-box"], { local: "true", "max-lanes": "3", "min-mem": "15", tags: "mac" });
    expect(addLocal.code).toBe(0);
    expect(addLocal.out).toContain("FLEET_ADDED local-box kind=local");

    const addRemote = await run(["add", "mini-2"], { "max-lanes": "4", "max-load": "6", tags: "mac,ci", json: "true" });
    expect((JSON.parse(addRemote.out) as FleetMachine).name).toBe("mini-2");
    await run(["add", "off-box"], { disabled: "true" });

    expect((await run(["list"])).out).toContain("off-box");
    const listed = JSON.parse((await run(["list"], { json: "true" })).out) as FleetMachine[];
    expect(listed.map((m) => m.name)).toEqual(["local-box", "mini-2", "off-box"]);

    expect((await run(["probe"], { tag: "mac" })).out).toContain("ELIGIBLE");
    const probed = JSON.parse((await run(["probe"], { tag: "mac", json: "true" })).out) as MachineProbe[];
    expect(probed.map((p) => p.name)).toEqual(["local-box", "mini-2"]);

    expect((await run(["pick"])).out).toBe("FLEET_PICK mini-2 load=1.00/8 mem=70% lanes=0/4");
    const pickRes = JSON.parse((await run(["pick"], { json: "true" })).out) as PickResult;
    expect(pickRes.ok && pickRes.machine.name).toBe("mini-2");
    expect((await run(["remove", "mini-2"])).out).toBe("FLEET_REMOVED mini-2");

    await expect(run(["pick"], { tag: "nonexistent" })).rejects.toThrow(Refusal);
    await expect(run([])).rejects.toThrow(Refusal);
    await expect(run(["bogus"])).rejects.toThrow(/unknown fleet command bogus/);
  });
});

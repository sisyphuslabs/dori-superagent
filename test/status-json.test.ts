import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.ts";
import { parse } from "../src/cli-args.ts";
import type { StatusSnapshot } from "../src/cli-up.ts";
import type { Deps } from "../src/harness.ts";
import type { Exec } from "../src/runtime/exec.ts";
import { HerdrRuntime } from "../src/runtime/herdr/index.ts";
import { Runtimes } from "../src/runtime/registry.ts";
import { RuntimeChoiceError } from "../src/runtime/select.ts";
import type { Item, Lane } from "../src/store-types.ts";
import { World, href } from "./fake.ts";
import { captureIo } from "./inbox-setup.ts";

const makeLane = (key: string, paneId: string, overrides: Partial<Lane> = {}): Lane => ({
  key,
  sessionRef: href(paneId),
  paneId,
  tabId: "",
  brief: `/tmp/${key}.md`,
  cwd: "/work",
  status: "working",
  createdAt: 1_000_000,
  lastActivityAt: 1_000_000,
  nudges: 0,
  log: [],
  ...overrides,
});

const makeItem = (id: string, status: Item["status"], overrides: Partial<Item> = {}): Item => ({
  id,
  title: id,
  brief: `/tmp/${id}.md`,
  cwd: "/work",
  priority: 5,
  status,
  attempts: 0,
  createdAt: 1_000_000,
  updatedAt: 1_000_000,
  log: [],
  ...overrides,
});

const withExec = (base: Deps, exec: Exec): Deps => ({
  ...base,
  exec,
  runtimes: new Runtimes("herdr", () => new HerdrRuntime(exec, "", { env: {}, sleep: async () => {} })),
});

describe("dori status --json and --live", () => {
  test("parses --json and --live as boolean flags", () => {
    const a = parse(["status", "--json", "--live"]);
    expect(a.pos).toEqual(["status"]);
    expect(a.flags.get("json")).toEqual(["true"]);
    expect(a.flags.get("live")).toEqual(["true"]);
    expect(() => parse(["status", "--json=true"])).toThrow("--json takes no value");
    expect(() => parse(["status", "--live=true"])).toThrow("--live takes no value");
  });

  test("dori status --json outputs runtime, roles, lanes, queued counts, backlog counts, and stop states", async () => {
    const w = new World();
    w.clock = 1_600_000;
    const d = w.deps();
    d.store.setRole("lead", href("w1:p1"));
    d.store.setRole("duty", href("w1:p2"));
    d.store.enqueue(href("w1:p1"), { at: 1_590_000, from: "cli", text: "msg-1" });
    d.store.enqueue(href("w1:p1"), { at: 1_595_000, from: "cli", text: "msg-2" });
    d.store.enqueue(href("w1:p3"), { at: 1_598_000, from: "lead", text: "ping" });

    d.store.saveLane(
      makeLane("lane-a", "w1:p3", {
        lastActivityAt: w.clock - 5 * 60_000,
        nudges: 2,
        log: [{ at: w.clock - 5 * 60_000, kind: "report", text: "halfway done" }],
      }),
    );
    d.store.saveLane(
      makeLane("lane-b", "w1:p4", { status: "done", createdAt: 1_000_001, lastActivityAt: w.clock - 10 * 60_000 }),
    );
    d.store.saveItem(makeItem("item-open", "open"));
    d.store.saveItem(makeItem("item-decide", "open", { decision: "pick postgres or sqlite?" }));
    d.store.saveItem(makeItem("item-running", "running"));
    d.store.saveItem(makeItem("item-done", "done"));
    d.store.saveItem(makeItem("item-dropped", "dropped"));
    d.store.setStop(1_500_000, "maint", "duty");
    d.store.setStop(1_550_000, "paused", "loop");

    const { code, out } = await captureIo(() => main(["status", "--json"], d));
    expect(code).toBe(0);
    expect(w.calls).toEqual([]);
    expect(JSON.parse(out) as StatusSnapshot).toEqual({
      home: d.store.root,
      runtime: { kind: "herdr", source: "config" },
      roles: {
        lead: { ref: "w1:p1", queued: 2 },
        duty: { ref: "w1:p2", queued: 0 },
      },
      lanes: [
        {
          key: "lane-a",
          status: "working",
          runtime: "herdr",
          ref: "w1:p3",
          cwd: "/work",
          ageMinutes: 5,
          nudges: 2,
          queued: 1,
          lastLog: { kind: "report", text: "halfway done", at: w.clock - 5 * 60_000 },
        },
        {
          key: "lane-b",
          status: "done",
          runtime: "herdr",
          ref: "w1:p4",
          cwd: "/work",
          ageMinutes: 10,
          nudges: 0,
          queued: 0,
        },
      ],
      backlog: { open: 2, decide: 1, running: 1, done: 1, dropped: 1 },
      stopped: { duty: { at: 1_500_000, reason: "maint" }, loop: { at: 1_550_000, reason: "paused" } },
    });

    const unsetDeps: Deps = {
      ...d,
      choice: () => {
        throw new RuntimeChoiceError("no runtime installed");
      },
    };
    d.store.clearStop("duty");
    d.store.clearStop("loop");
    const unset = await captureIo(() => main(["status", "--json"], unsetDeps));
    expect(unset.code).toBe(0);
    const unsetSnap = JSON.parse(unset.out) as StatusSnapshot;
    expect(unsetSnap.runtime).toEqual({ error: "no runtime installed" });
    expect(unsetSnap.stopped).toEqual({});
  });

  test("dori status --json --live probes roles and open lanes concurrently and isolates probe errors", async () => {
    const w = new World();
    w.addPane("w1:p1", "idle").agent = "omo";
    w.addPane("w1:p2", "working").agent = "pi";
    w.addPane("w1:p3", "idle").agent = "omo";
    w.addPane("w1:p4", "working");
    w.addPane("w1:p5", "idle");
    w.addPane("w1:p6", "idle");

    const base = w.deps();
    base.store.setRole("lead", href("w1:p1"));
    base.store.setRole("duty", href("w1:p2"));
    base.store.saveLane(makeLane("lane-a", "w1:p3", { createdAt: 1 }));
    base.store.saveLane(makeLane("lane-err", "w1:p4", { createdAt: 2 }));
    base.store.saveLane(makeLane("lane-done", "w1:p5", { status: "done", createdAt: 3 }));
    base.store.saveLane(makeLane("lane-lost", "w1:p6", { status: "lost", createdAt: 4 }));

    const rolesBefore = readFileSync(join(base.store.root, "roles.json"), "utf8");
    const laneBefore = readFileSync(join(base.store.root, "lanes", "lane-err.json"), "utf8");

    const probedIds: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });

    const gatedExec: Exec = async (cmd, argv, opts) => {
      if (cmd === "herdr" && argv[0] === "pane" && argv[1] === "get") {
        const id = argv[2] ?? "";
        probedIds.push(id);
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        if (probedIds.length === 4) releaseBarrier();
        await barrier;
        inFlight -= 1;
        if (id === "w1:p4") return { code: 1, stdout: "", stderr: "daemon unreachable" };
      }
      return w.exec(cmd, argv, opts);
    };

    const { code, out } = await captureIo(() => main(["status", "--json", "--live"], withExec(base, gatedExec)));
    expect(code).toBe(0);
    expect(maxInFlight).toBe(4);
    expect([...probedIds].sort((a, b) => a.localeCompare(b))).toEqual(["w1:p1", "w1:p2", "w1:p3", "w1:p4"]);

    const snap = JSON.parse(out) as StatusSnapshot;
    expect(snap.roles.lead?.live).toEqual({ status: "idle", shellInFront: false, agent: "omo" });
    expect(snap.roles.duty?.live).toEqual({ status: "working", shellInFront: false, agent: "pi" });
    const laneA = snap.lanes.find((l) => l.key === "lane-a");
    expect(laneA?.live).toEqual({ status: "idle", shellInFront: false, agent: "omo" });
    const errLive = snap.lanes.find((l) => l.key === "lane-err")?.live;
    expect(errLive && "error" in errLive ? errLive.error : "").toContain("daemon unreachable");
    expect(snap.lanes.find((l) => l.key === "lane-done")?.live).toBeUndefined();
    expect(snap.lanes.find((l) => l.key === "lane-lost")?.live).toBeUndefined();
    expect(readFileSync(join(base.store.root, "roles.json"), "utf8")).toBe(rolesBefore);
    expect(readFileSync(join(base.store.root, "lanes", "lane-err.json"), "utf8")).toBe(laneBefore);
  });

  test("dori status --live appends live status to text output while bare dori status stays unchanged", async () => {
    const w = new World();
    w.addPane("w1:p1", "idle");
    w.addPane("w1:p2", "shell");
    w.addPane("w1:p3", "working");
    w.addPane("w1:p4", "working");
    w.addPane("w1:p5", "idle");

    const base = w.deps();
    base.store.setRole("lead", href("w1:p1"));
    base.store.setRole("duty", href("w1:p2"));
    base.store.saveLane(
      makeLane("lane-a", "w1:p3", { createdAt: 1, log: [{ at: w.clock, kind: "report", text: "working hard" }] }),
    );
    base.store.saveLane(makeLane("lane-err", "w1:p4", { createdAt: 2 }));
    base.store.saveLane(makeLane("lane-done", "w1:p5", { status: "done", createdAt: 3 }));

    const bare = await captureIo(() => main(["status"], base));
    expect(bare.code).toBe(0);
    expect(w.calls).toEqual([]);
    expect(bare.out).not.toContain("[live:");
    const bareLines = bare.out.split("\n");
    expect(bareLines[0]).toBe("RUNTIME herdr (from config)");
    expect(bareLines[1]).toBe(`lead=w1:p1 duty=w1:p2 home=${base.store.root}`);
    expect(bareLines[2]).toContain("report: working hard");

    const failingExec: Exec = async (cmd, argv, opts) => {
      if (cmd === "herdr" && argv[0] === "pane" && argv[1] === "get" && argv[2] === "w1:p4")
        return { code: 1, stdout: "", stderr: "socket closed" };
      return w.exec(cmd, argv, opts);
    };
    const live = await captureIo(() => main(["status", "--live"], withExec(base, failingExec)));
    expect(live.code).toBe(0);
    const liveLines = live.out.split("\n");
    expect(liveLines[0]).toBe("RUNTIME herdr (from config)");
    expect(liveLines[1]).toBe(`lead=w1:p1[live:idle] duty=w1:p2[live:shell] home=${base.store.root}`);
    expect(liveLines.find((l) => l.startsWith("lane-a"))).toEndWith("report: working hard [live:working]");
    expect(liveLines.find((l) => l.startsWith("lane-err"))).toEndWith("[live:error]");
    expect(liveLines.find((l) => l.startsWith("lane-done"))).not.toContain("[live:");
  });
});

import { afterEach, describe, expect, jest, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { backlogDecide, backlogDrop } from "../src/backlog.ts";
import { startLane } from "../src/lanes.ts";
import { HOUR, loopTick } from "../src/loop.ts";
import { OUTSIDE_TIMEOUT_MS } from "../src/outside.ts";
import type { ExecResult } from "../src/runtime/exec.ts";
import { setup } from "./loop-setup.ts";

const START = ["launcher", "start", "{key}", "{brief}", "{cwd}"];
const STATUS = ["launcher", "status"];
const said = (stdout: string, code = 0): ExecResult => ({ code, stdout, stderr: "" });

/** A command that never answers: the loop's own deadline is the only thing that ends the wait. */
const hangs = (): Promise<ExecResult> => {
  queueMicrotask(() => jest.advanceTimersByTime(OUTSIDE_TIMEOUT_MS));
  return new Promise(() => {});
};

/** A launcher that keeps its own job list: `start` adds a running job, `status` prints the list. */
function outside(hooks: Record<string, string[]> = { startCommand: START, statusCommand: STATUS }) {
  const jobs = new Map<string, "running" | "done">();
  const listed = (state: string) => [...jobs].filter(([, s]) => s === state).map(([key]) => key);
  const launcher = {
    jobs,
    starts: [] as string[][],
    onStart: async (): Promise<ExecResult> => said(""),
    onStatus: async (): Promise<ExecResult> =>
      said(JSON.stringify({ running: listed("running"), done: listed("done") })),
  };
  const s = setup({
    exec: (inner) => async (cmd, argv, options) => {
      if (cmd !== "launcher") return inner(cmd, argv, options);
      if (argv[0] === "status") return launcher.onStatus();
      launcher.starts.push(argv.slice(1));
      jobs.set(String(argv[1]), "running");
      return launcher.onStart();
    },
  });
  const configure = (value: Record<string, string[]>) =>
    writeFileSync(join(s.d.store.root, "config.json"), JSON.stringify({ hooks: value }));
  configure(hooks);
  const hourly = (o: Parameters<typeof loopTick>[1] = {}) => {
    s.w.clock += HOUR;
    return loopTick(s.d, o);
  };
  const started = () => launcher.starts.map(([key]) => key);
  return { ...s, launcher, configure, hourly, started };
}

afterEach(() => {
  jest.useRealTimers();
});

describe("hourly loop with an outside launcher", () => {
  test("starts each job once through startCommand, never again while it runs, and closes it when it is done", async () => {
    const { d, add, hourly, launcher, started } = outside();
    const { brief, cwd } = add("job-a");

    expect((await hourly()).started).toEqual(["job-a (p5)"]);
    expect(launcher.starts).toEqual([["job-a", brief, cwd]]);
    expect(d.store.lanes()).toEqual([]);

    expect((await hourly()).started).toEqual([]);
    expect(d.store.item("job-a")!.status).toBe("running");

    launcher.jobs.set("job-a", "done");
    expect((await hourly()).synced).toEqual(["job-a done (outside job done)"]);
    expect(d.store.item("job-a")!.status).toBe("done");
    await hourly();
    expect(started()).toEqual(["job-a"]);
  });

  const lost: [string, () => Promise<ExecResult>][] = [
    ["exits non-zero", async () => said("", 1)],
    ["breaks off", () => Promise.reject(new Error("connection reset"))],
    ["never returns", hangs],
  ];
  test.each(lost)("a start that begins the job but %s is not repeated, and the lead is told", async (_, onStart) => {
    jest.useFakeTimers();
    const { d, lead, add, hourly, launcher, started } = outside();
    add("job-a");
    launcher.onStart = onStart;

    await hourly();
    expect(lead.received.at(-1)).toContain("job-a may be running: hooks.startCommand gave no clear answer");
    await hourly();
    expect(d.store.item("job-a")!.status).toBe("running");
    expect(started()).toEqual(["job-a"]);
  });

  const unclear: [string, () => Promise<ExecResult>][] = [
    ["fails", async () => said('{"running":[],"done":[]}', 1)],
    ["prints nothing", async () => said("")],
    ["prints rubbish", async () => said("all good")],
    ["is cut short", async () => said('{"running":["job-')],
    ["leaves out a list", async () => said('{"running":[]}')],
    ["lists something that is not a key", async () => said('{"running":[7],"done":[]}')],
    ["never returns", hangs],
  ];
  test.each(unclear)(
    "a status command that %s means maybe running: nothing starts, the lead is told",
    async (_, bad) => {
      jest.useFakeTimers();
      const { d, lead, add, hourly, launcher, started } = outside();
      add("job-a");
      await hourly();
      add("job-b");
      launcher.onStatus = bad;

      const run = await hourly();
      expect(run.started).toEqual([]);
      expect(run.status!.lanes).toBe(1);
      expect(lead.received.at(-1)).toContain("outside jobs unknown");
      expect(d.store.item("job-a")!.status).toBe("running");
      expect(d.store.item("job-b")!.status).toBe("open");
      expect(d.store.lanes()).toEqual([]);
      expect(started()).toEqual(["job-a"]);
    },
  );

  test("a job the launcher no longer knows becomes a question; only the answer starts it again", async () => {
    const { d, add, hourly, launcher, started } = outside();
    add("job-a");
    await hourly();
    launcher.jobs.clear();

    expect((await hourly()).asked[0]).toStartWith("[DECIDE job-a] ");
    await hourly();
    expect(started()).toEqual(["job-a"]);

    backlogDecide(d, "job-a", "retry");
    await hourly();
    await hourly();
    expect(started()).toEqual(["job-a", "job-a"]);
  });

  test("the lane limit counts every job the launcher reports as running, and lanes, each once", async () => {
    const { d, brief, add, hourly, launcher, started } = outside();
    await startLane(d, "both", brief, { group: "w1" });
    launcher.jobs.set("both", "running").set("by-hand", "running").set("finished", "done");
    add("job-a");
    add("job-b");

    const run = await hourly({ maxLanes: 3 });
    expect(started()).toEqual(["job-a"]);
    expect(run.status).toMatchObject({ lanes: 3, adhoc: ["both", "by-hand"] });
  });

  test("a waiting job that already runs outside is taken over, not started", async () => {
    const { d, add, hourly, launcher, started } = outside();
    add("job-a");
    launcher.jobs.set("job-a", "running");
    await hourly();
    expect(d.store.item("job-a")!.status).toBe("running");
    launcher.jobs.set("job-a", "done");
    await hourly();
    expect(d.store.item("job-a")!.status).toBe("done");
    expect(started()).toEqual([]);
  });

  test("a loop stopped while it chooses starts nothing; one stopped during a start starts nothing more", async () => {
    const { w, d, add, hourly, launcher, started } = outside();
    add("job-a");
    add("job-b");
    const answer = launcher.onStatus;
    launcher.onStatus = async () => {
      d.store.setStop(w.clock, "maintenance");
      return answer();
    };
    expect((await hourly()).held).toContain("stopped: maintenance; no more starts this run");
    expect(started()).toEqual([]);

    launcher.onStatus = answer;
    d.store.clearStop();
    launcher.onStart = async () => {
      d.store.setStop(w.clock, "maintenance");
      return said("");
    };
    await hourly();
    expect(started()).toEqual(["job-a"]);
    expect(d.store.item("job-b")!.status).toBe("open");
  });

  test("a second loop run during a start does not start the job again, even when the lock was lost", async () => {
    const { d, add, tick, launcher, started } = outside();
    add("job-a");
    const second: (string | undefined)[] = [];
    launcher.onStart = async () => {
      launcher.onStart = async () => said("");
      launcher.jobs.clear(); // the launcher does not list the job yet
      second.push((await tick()).skipped);
      rmSync(d.store.lockPath("loop"));
      second.push((await tick()).skipped);
      return said("");
    };
    await tick();
    expect(second).toEqual([`locked by pid ${process.pid}`, undefined]);
    expect(started()).toEqual(["job-a"]);
  });

  test("a job dropped while another one starts stays dropped", async () => {
    const { d, add, hourly, launcher, started } = outside();
    add("job-a");
    add("job-b");
    launcher.onStart = async () => {
      backlogDrop(d, "job-b");
      return said("");
    };
    await hourly();
    expect(started()).toEqual(["job-a"]);
    expect(d.store.item("job-b")!.status).toBe("dropped");
  });

  test("startCommand without statusCommand starts nothing, outside or as a lane", async () => {
    const { d, lead, add, hourly, started } = outside({ startCommand: START });
    add("job-a");
    await hourly();
    expect(lead.received.at(-1)).toContain("hooks.startCommand needs hooks.statusCommand");
    expect(started()).toEqual([]);
    expect(d.store.lanes()).toEqual([]);
  });

  test("turning the setting off while a job runs does not start it as a lane; dropping the job frees the loop", async () => {
    const { d, lead, add, hourly, configure } = outside();
    add("job-a");
    await hourly();
    add("job-b");
    configure({});
    await hourly();
    expect(lead.received.at(-1)).toContain("outside jobs unknown");
    expect(d.store.lanes()).toEqual([]);

    configure({ statusCommand: STATUS });
    expect((await hourly({ maxLanes: 1 })).held[0]).toContain("0 free of 1 lanes");
    expect(d.store.lanes()).toEqual([]);

    configure({});
    backlogDrop(d, "job-a");
    await hourly();
    expect(d.store.lanes().map((l) => l.key)).toEqual(["job-b"]);
  });
});

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { restoreLanes } from "../src/restore.ts";
import type { Runner } from "../src/run.ts";
import { sessionDirFor } from "../src/session-id.ts";
import { done, herdr, lane, plain, restoreWorld, type RestoreWorld, sessionPath, sid } from "./restore-world.ts";

// herdr keeps its pane ids over a restart and reopens the agents itself, as a bare `omo --session <file>`.
let w: RestoreWorld;
beforeEach(() => {
  w = restoreWorld();
});
afterEach(() => w.state.done());

const bare = (n: number) => `/x/omo --session ${sessionPath(n)}`;

test("an omo that herdr brought back without the lane's flags is closed before the lane opens with them", async () => {
  await w.register(lane(1), lane(2));
  const d = herdr(w, [{ id: "w1:p1", cmd: bare(1) }, { id: "w1:p2" }]);
  const first = await restoreLanes(d);
  const second = await restoreLanes(d);
  expect([first.exitCode, ...plain(first.lines).slice(0, 2)]).toEqual([0, "OPENED lane-1", "OPENED lane-2"]);
  expect(plain(second.lines)).toEqual(["LIVE lane-1", "LIVE lane-2"]);
  // The other pane holds only a shell, which nothing shows to be the lane's.
  expect(done(w, "close")).toEqual(["w1:p1"]);
  const at = (verb: string, part: string) =>
    w.world.calls.findIndex((c) => c[2] === verb && c.slice(3).join(" ").includes(part));
  expect(at("close", "w1:p1")).toBeLessThan(at("run", sid(1)));
});

test("a lane that runs with its flags is left alone, though its session was opened by a path", async () => {
  await w.register(lane(1));
  const cmd = `/x/omo --no-ask-user --model m --session ${sessionPath(1)}`;
  expect(await restoreLanes(herdr(w, [{ id: "w1:p1", cmd }]))).toEqual({
    exitCode: 0,
    lines: ["LIVE lane-1 herdr:w1:p1"],
  });
  expect(done(w, "close")).toEqual([]);
});

test("a bare omo is not closed in a long turn, for a paused lane, in the lead's pane or beside a second holder", async () => {
  await w.register(lane(1));
  const left = async (over: { status?: string; leadPane?: string; ps?: string } = {}) => {
    const d = herdr(w, [{ id: "w1:p1", cmd: bare(1), ...(over.status ? { status: over.status } : {}) }]);
    const run: Runner = async (argv, opts) => {
      const answer = await d.run(argv, opts);
      return argv[0] === "ps" && over.ps ? { ...answer, out: `${answer.out}\n${over.ps}` } : answer;
    };
    return (await restoreLanes({ ...d, run, config: { ...d.config, leadPane: over.leadPane ?? "" } })).lines[0];
  };
  expect(await left({ status: "working" })).toBe("LEFT lane-1: herdr:w1:p1: runs without its flags and is working");
  expect(await left({ leadPane: "w1:p1" })).toBe(
    "LEFT lane-1: its session runs in herdr:w1:p1, which is also the lead's or another lane's",
  );
  expect(await left({ ps: `77 1 omo --session ${sid(1)}` })).toBe(
    "LEFT lane-1: its session is open as pid 77, not in its own terminal",
  );
  await w.register(lane(1), { ...lane(1), status: "paused" });
  expect(await left()).toBe("SKIPPED lane-1 is paused; dori restore --paused opens it");
  expect(done(w, "close")).not.toContain("w1:p1");
  expect(done(w, "run")).toEqual([]);
});

test("a bare omo whose session is kept in another folder than the lane's is not closed", async () => {
  await w.register(lane(1));
  const other = sessionDirFor(join(w.state.dir, "sessions"), "/elsewhere");
  mkdirSync(other, { recursive: true });
  writeFileSync(join(other, `2026-01-01T11-30-00-000Z_${sid(1)}.jsonl`), "{}\n");
  const r = await restoreLanes(herdr(w, [{ id: "w1:p1", cmd: bare(1) }]));
  expect(r.exitCode).toBe(1);
  expect(r.lines[0]).toStartWith("LEFT lane-1: its session belongs to another folder than /repo");
  expect(done(w, "close")).toEqual([]);
});

test("a short turn that starts while the new terminal is being made is waited for", async () => {
  await w.register(lane(1));
  const pane = { id: "w1:p1", cmd: bare(1), status: "idle" };
  const d = herdr(w, [pane]);
  const run: Runner = async (argv, opts) => {
    if (argv[2] === "create") pane.status = "working";
    return d.run(argv, opts);
  };
  let waited = 0;
  const sleep = async () => {
    if (pane.status === "working" && ++waited === 3) pane.status = "done";
  };
  const r = await restoreLanes({ ...d, run, clock: { ...d.clock, sleep } });
  expect([r.exitCode, r.lines[0]]).toEqual([0, "OPENED lane-1 herdr:w1:p51"]);
  expect(done(w, "close")).toEqual(["w1:p1"]);
});

test("a closed omo that takes a while to end is waited for", async () => {
  await w.register(lane(1));
  const d = herdr(w, [{ id: "w1:p1", cmd: bare(1) }]);
  let left = 3;
  const run: Runner = async (argv, opts) => {
    const answer = await d.run(argv, opts);
    const ending = argv[0] === "ps" && done(w, "close").length > 0 && left-- > 0;
    return ending ? { ...answer, out: `${answer.out}\n1502 1 ${bare(1)}` } : answer;
  };
  expect((await restoreLanes({ ...d, run })).lines[0]).toBe("OPENED lane-1 herdr:w1:p51");
});

test("an agent herdr only remembers after its restart is not a live lane", async () => {
  await w.register(lane(1));
  const r = await restoreLanes(herdr(w, [{ id: "w1:p1", remembered: true, status: "idle" }]));
  expect(r.lines[0]).toBe("OPENED lane-1 herdr:w1:p51");
});

test("a bare omo in a session that is only guessed to be the lane's is not a live lane, and is left alone", async () => {
  await w.register({ ...lane(1), sessionVia: "start-time" });
  const r = await restoreLanes(herdr(w, [{ id: "w1:p1", cmd: bare(1) }]));
  expect(r).toEqual({
    exitCode: 1,
    lines: ["LEFT lane-1: herdr:w1:p1: an omo herdr reopened runs there, in a session that is not surely the lane's"],
  });
  expect(done(w, "close")).toEqual([]);
});

test("a new pane that gets an old id, the lane's own or another lane's of the same batch, is not closed", async () => {
  await w.register(lane(1), lane(2), lane(3));
  const d = herdr(w, [], { ids: ["w1:p1", "w1:p3", "w1:p2"] });
  const first = await restoreLanes(d);
  expect([first.exitCode, ...plain(first.lines).slice(0, 3)]).toEqual([
    0,
    "OPENED lane-1",
    "OPENED lane-2",
    "OPENED lane-3",
  ]);
  expect(done(w, "close")).toEqual([]);
  expect(plain((await restoreLanes(d)).lines)).toEqual(["LIVE lane-1", "LIVE lane-2", "LIVE lane-3"]);
});

test("a pane that cannot be closed again is named beside the reason the lane was left", async () => {
  await w.register(lane(1));
  const d = herdr(w, []);
  const run: Runner = async (argv, opts) => {
    if (argv[2] === "create") w.hands.table = `77 1 omo --session ${sid(1)}`;
    return argv[2] === "close" ? { code: 1, out: "", err: "busy" } : d.run(argv, opts);
  };
  expect((await restoreLanes({ ...d, run })).lines).toEqual([
    "LEFT lane-1: its session is open as pid 77; the pane made for it, herdr:w1:p51, could not be closed",
  ]);
});

test("what the bare omo watched is stopped once that omo has ended, and nothing else is", async () => {
  await w.register(lane(1));
  w.hands.table = "1601 1501 tail -n 0 -F /tmp/build.log\n1602 1 tail -n 0 -F /tmp/other.log";
  const d = herdr(w, [{ id: "w1:p1", cmd: bare(1) }]);
  let ending = 2;
  const run: Runner = async (argv, opts) => {
    const answer = await d.run(argv, opts);
    const still = argv[0] === "ps" && argv[1] === "-U" && done(w, "close").length > 0 && ending-- > 0;
    return still ? { ...answer, out: `${answer.out}\n1501 1 ${bare(1)}` } : answer;
  };
  await restoreLanes({ ...d, run });
  const calls = w.world.calls.map((c) => c.join(" "));
  expect(calls.filter((c) => c.startsWith("kill"))).toEqual(["kill -TERM 1601"]);
  expect(ending).toBeLessThanOrEqual(0);
  expect(calls.indexOf("kill -TERM 1601")).toBeLessThan(calls.findIndex((c) => c.startsWith("herdr pane run")));
  expect((await d.registry.read("lane-1"))?.history?.at(-1)?.note).toContain("stopped: 1601");
});

test("a lane paused while its turn is waited for keeps the agent it has", async () => {
  await w.register(lane(1));
  const pane = { id: "w1:p1", cmd: bare(1), status: "idle" };
  const d = herdr(w, [pane]);
  const run: Runner = async (argv, opts) => {
    if (argv[2] === "create") pane.status = "working";
    return d.run(argv, opts);
  };
  const sleep = async () => {
    if (pane.status !== "working") return;
    pane.status = "idle";
    await w.register(lane(1, { status: "paused" }));
  };
  const r = await restoreLanes({ ...d, run, clock: { ...d.clock, sleep } });
  expect(r.lines[0]).toBe("LEFT lane-1: is paused by now");
  expect(done(w, "close")).toEqual(["w1:p51"]); // only the pane that was made for it
});

test("a pane that shows a shell, or is not back yet, is waited for: herdr may still start the lane's agent there", async () => {
  await w.register(lane(1), lane(2));
  const panes: { id: string; cmd?: string }[] = [{ id: "w1:p1" }];
  const d = herdr(w, panes);
  let slept = 0;
  const sleep = async () => {
    if (++slept !== 3) return;
    panes[0]!.cmd = `omo --model m1 --session ${sid(1)}`;
    panes.push({ id: "w1:p2", cmd: `omo --model m1 --session ${sid(2)}` });
  };
  const r = await restoreLanes({ ...d, clock: { ...d.clock, sleep } });
  expect(r).toEqual({ exitCode: 0, lines: ["LIVE lane-1 herdr:w1:p1", "LIVE lane-2 herdr:w1:p2"] });
  expect(done(w, "run")).toEqual([]);
});

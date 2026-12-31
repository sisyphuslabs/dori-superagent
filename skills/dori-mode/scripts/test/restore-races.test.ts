import { afterEach, beforeEach, expect, test } from "bun:test";

import { restoreLanes } from "../src/restore.ts";
import type { Runner } from "../src/run.ts";
import { done, herdr, lane, restoreWorld, type RestoreWorld, sessionPath, sid, starts } from "./restore-world.ts";

// What changes while dori restore is at work: herdr still puts agents back, people type, a sweep writes the registry.
let w: RestoreWorld;
beforeEach(() => {
  w = restoreWorld();
});
afterEach(() => w.state.done());

const bare = (n: number) => `/x/omo --session ${sessionPath(n)}`;

test("a pane whose omo was replaced during the wait is not closed", async () => {
  await w.register(lane(1));
  const pane = { id: "w1:p1", cmd: bare(1), status: "idle" };
  const d = herdr(w, [pane]);
  const run: Runner = async (argv, opts) => {
    if (argv[2] === "create") pane.status = "working";
    return d.run(argv, opts);
  };
  const sleep = async () => {
    if (pane.status === "working") Object.assign(pane, { cmd: `omo --model m2 --session ${sid(7)}`, status: "idle" });
  };
  const r = await restoreLanes({ ...d, run, clock: { ...d.clock, sleep } });
  expect(r.lines[0]).toBe("LEFT lane-1: something else runs in herdr:w1:p1 by now");
  expect(done(w, "close")).toEqual(["w1:p51"]);
  expect(starts(w)).toEqual([]);
});

test("a child task that starts while the pane is checked keeps it open", async () => {
  await w.register(lane(1));
  const rule = "─".repeat(12);
  const pane = { id: "w1:p1", cmd: bare(1), status: "idle", screen: "" };
  const d = herdr(w, [pane]);
  let made = 0;
  const run: Runner = async (argv, opts) => {
    if (argv[2] === "create") made++;
    // The process table is read again once the wait is over.
    if (made > 0 && argv[0] === "ps" && argv[1] === "-U" && ++made > 2)
      Object.assign(pane, { status: "working", screen: ["x", rule, "❯", rule, " ⠇ child · running", "~"].join("\n") });
    return d.run(argv, opts);
  };
  const r = await restoreLanes({ ...d, run });
  expect(r.lines[0]).toBe("LEFT lane-1: the omo herdr reopened in herdr:w1:p1 is running child tasks");
  expect(done(w, "close")).toEqual(["w1:p51"]);
});

test("a command that starts while the pane is checked keeps it open", async () => {
  await w.register(lane(1));
  w.started(1, { job: 1601 });
  const d = herdr(w, [{ id: "w1:p1", cmd: bare(1) }]);
  let tables = -1;
  const run: Runner = async (argv, opts) => {
    if (argv[2] === "create") tables = 0;
    // Only the last table before the close shows it.
    if (tables >= 0 && argv[0] === "ps" && argv[1] === "-A" && ++tables === 1)
      w.hands.table = "1601 1501 bun run build";
    return d.run(argv, opts);
  };
  const r = await restoreLanes({ ...d, run });
  expect(r.lines[0]).toBe("LEFT lane-1: the omo herdr reopened in herdr:w1:p1 is running a command, pid 1601");
  expect(done(w, "close")).toEqual(["w1:p51"]);
});

test("an agent herdr puts back after the lane was opened is named by this run and by the next", async () => {
  await w.register(lane(1));
  const panes: { id: string; cmd?: string }[] = [{ id: "w1:p1" }];
  const d = herdr(w, panes);
  const run: Runner = async (argv, opts) => {
    const answer = await d.run(argv, opts);
    if (argv[2] === "run") panes[0]!.cmd = bare(1);
    return answer;
  };
  const line = "LEFT lane-1: its session is open as pid 1501 too, not only in herdr:w1:p51";
  expect(await restoreLanes({ ...d, run })).toEqual({ exitCode: 1, lines: [line] });
  expect(await restoreLanes({ ...d, run })).toEqual({ exitCode: 1, lines: [line] });
});

test("a lane whose record names another lane's session is not taken for live there", async () => {
  await w.register(lane(1), lane(2, { session: sid(1), sessionVia: "argv" }));
  for (const n of [1, 2]) w.sessionFile(n, `You are the lane-${n} lane; report as the brief says.`);
  const own = `omo --model m1 --session ${sid(1)}`;
  const r = await restoreLanes(herdr(w, [{ id: "w1:p2", cmd: own }]));
  expect(r.lines).toContain("LEFT lane-2: herdr:w1:p2: an agent that is not this lane's runs there");
});

test("a sweep that writes the old record back does not lose the new pane", async () => {
  await w.register(lane(1));
  const d = herdr(w, []);
  const run: Runner = async (argv, opts) => {
    const answer = await d.run(argv, opts);
    if (argv[2] === "run") await w.register(lane(1, { lastNudgeAt: 5 }));
    return answer;
  };
  expect((await restoreLanes({ ...d, run })).lines[0]).toBe("OPENED lane-1 herdr:w1:p51");
  expect(await d.registry.read("lane-1")).toMatchObject({ pane: "w1:p51", session: sid(1), lastNudgeAt: 5 });
});

test("an omo that does not end after its pane was closed is named with what it started", async () => {
  await w.register(lane(1));
  w.hands.table = "1601 1501 tail -n 0 -F /tmp/build.log";
  const d = herdr(w, [{ id: "w1:p1", cmd: bare(1) }]);
  const run: Runner = async (argv, opts) => {
    const answer = await d.run(argv, opts);
    const still = argv[0] === "ps" && argv[1] === "-U" && done(w, "close").includes("w1:p1");
    return still ? { ...answer, out: `${answer.out}\n1501 1 ${bare(1)}` } : answer;
  };
  expect((await restoreLanes({ ...d, run })).lines[0]).toBe(
    "LEFT lane-1: its session is open as pid 1501; what it started was not stopped: 1601",
  );
  expect(starts(w)).toEqual([]);
});

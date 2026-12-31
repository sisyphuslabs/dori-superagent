import { afterEach, beforeEach, expect, test } from "bun:test";

import { restoreLanes } from "../src/restore.ts";
import { done, herdr, lane, restoreWorld, type RestoreWorld, sessionPath, sid, starts } from "./restore-world.ts";

// What dori restore may end. A pane id proves nothing by itself, so for each thing the lane's old pane can hold: is the
// pane closed, which processes are stopped, is the lane opened, and what is said.
let w: RestoreWorld;
beforeEach(() => {
  w = restoreWorld();
});
afterEach(() => w.state.done());

const bare = (n: number) => `/x/omo --session ${sessionPath(n)}`;
const flagged = `omo --model m1 --session ${sid(1)}`;
const WATCH = "1601 1501 tail -n 0 -F /tmp/build.log";
// omo between turns, as its screen shows it: herdr calls it working as long as monitors or child tasks run.
const RULE = "─".repeat(12);
const box = (...rows: string[]) => ["answer", RULE, "❯", RULE, ...rows, "~/repo", "m1"].join("\n");
type Holds = Omit<Parameters<typeof herdr>[1][number], "id">;
type Row = {
  readonly holds?: Holds;
  /** More lines of the process table. */ readonly also?: string;
  /** What omo has on record of them. */ readonly started?: Parameters<RestoreWorld["started"]>[1];
  readonly closed: boolean;
  readonly stopped?: string;
  readonly opened: boolean;
  readonly says: string;
};
const LEFT = "LEFT lane-1: ";
const ROWS: Readonly<Record<string, Row>> = {
  "nothing: it is gone": { closed: false, opened: true, says: "OPENED lane-1 herdr:w1:p51" },
  "only a shell": { holds: {}, closed: false, opened: true, says: "OPENED lane-1 herdr:w1:p51" },
  "a person's program": {
    holds: { program: "vim" },
    also: "1601 1501 make watch",
    closed: false,
    opened: true,
    says: "OPENED lane-1 herdr:w1:p51",
  },
  "the bare omo of its session": {
    holds: { cmd: bare(1) },
    closed: true,
    opened: true,
    says: "OPENED lane-1 herdr:w1:p51",
  },
  "the bare omo of its session with a monitor": {
    holds: { cmd: bare(1) },
    also: WATCH,
    closed: true,
    stopped: "1601",
    opened: true,
    says: "OPENED lane-1 herdr:w1:p51",
  },
  "the bare omo of its session in a turn": {
    holds: { cmd: bare(1), status: "working" },
    also: WATCH,
    closed: false,
    opened: false,
    says: `${LEFT}herdr:w1:p1: runs without its flags and is working`,
  },
  "the bare omo of its session with a child task running": {
    holds: { cmd: bare(1), status: "working", screen: box(" ⠇ child one · running") },
    also: "1601 1501 bun test",
    closed: false,
    opened: false,
    says: `${LEFT}herdr:w1:p1: runs without its flags and is running child tasks`,
  },
  "the bare omo of its session with a background command": {
    holds: { cmd: bare(1) },
    also: "1601 1501 bun run build",
    started: { job: 1601 },
    closed: false,
    opened: false,
    says: `${LEFT}herdr:w1:p1: runs without its flags and is running a command, pid 1601`,
  },
  "the bare omo of its session with a monitor that does not start again": {
    holds: { cmd: bare(1) },
    also: "1601 1501 /bin/bash -c until gh run view 1; do sleep 9; done",
    started: { once: 1601 },
    closed: false,
    opened: false,
    says: `${LEFT}herdr:w1:p1: runs without its flags and is running a command, pid 1601`,
  },
  "the bare omo of its session with a record that cannot be read": {
    holds: { cmd: bare(1) },
    started: "torn",
    closed: false,
    opened: false,
    says: `${LEFT}JSON Parse error: Expected '}'`,
  },
  "the bare omo of its session with a persistent monitor": {
    holds: { cmd: bare(1) },
    also: "1601 1501 /bin/bash -c while sleep 5; do date; done\n1602 1601 sleep 5\n999 1 sleep 9",
    // 999 is of an omo that is gone; the number was given out again.
    started: { always: 1601, job: 999 },
    closed: true,
    stopped: "1601 1602",
    opened: true,
    says: "OPENED lane-1 herdr:w1:p51",
  },
  "the bare omo of its session whose child task has just ended": {
    holds: { cmd: bare(1), status: "working", screen: box() },
    closed: true,
    opened: true,
    says: "OPENED lane-1 herdr:w1:p51",
  },
  "the bare omo of its session with a screen that cannot be read": {
    holds: { cmd: bare(1), status: "working", screen: "" },
    closed: false,
    opened: false,
    says: `${LEFT}herdr:w1:p1: runs without its flags and is working`,
  },
  "the bare omo of its session behind a shell someone works in": {
    holds: { cmd: bare(1), stopped: true },
    also: "1601 1001 make watch",
    closed: false,
    opened: false,
    says: `${LEFT}herdr:w1:p1: runs without its flags and is behind a shell`,
  },
  "the bare omo of its session, which runs elsewhere too": {
    holds: { cmd: bare(1) },
    also: `77 1 omo --session ${sid(1)}`,
    closed: false,
    opened: false,
    says: `${LEFT}its session is open as pid 77, not in its own terminal`,
  },
  "the bare omo of another session": {
    holds: { cmd: bare(8) },
    also: WATCH,
    closed: false,
    opened: false,
    says: `${LEFT}herdr:w1:p1: an omo herdr reopened runs there, in a session that is not surely the lane's`,
  },
  "another agent": {
    holds: { cmd: `omo --model m1 --session ${sid(8)}` },
    also: WATCH,
    closed: false,
    opened: false,
    says: `${LEFT}herdr:w1:p1: an agent that is not this lane's runs there`,
  },
  "the lane's own agent, whose session runs elsewhere too": {
    holds: { cmd: flagged },
    also: `77 1 ${bare(1)}`,
    closed: false,
    opened: false,
    says: `${LEFT}its session is open as pid 77 too, not only in herdr:w1:p1`,
  },
  "the lane's own agent": {
    holds: { cmd: flagged },
    also: WATCH,
    closed: false,
    opened: false,
    says: "LIVE lane-1 herdr:w1:p1",
  },
};

for (const [name, row] of Object.entries(ROWS))
  test(`an old pane that holds ${name} is ${row.closed ? "closed" : "left as it is"}`, async () => {
    await w.register(lane(1));
    if (row.started) w.started(1, row.started);
    w.hands.table = row.also ?? "";
    const r = await restoreLanes(herdr(w, row.holds ? [{ id: "w1:p1", ...row.holds }] : []));
    expect({
      closed: done(w, "close"),
      stopped: w.world.calls.filter((c) => c[0] === "kill").map((c) => c.slice(2).join(" ")),
      opened: starts(w).length > 0,
      says: r.lines[0],
    }).toEqual({
      closed: row.closed ? ["w1:p1"] : [],
      stopped: row.stopped ? [row.stopped] : [],
      opened: row.opened,
      says: row.says,
    });
  });

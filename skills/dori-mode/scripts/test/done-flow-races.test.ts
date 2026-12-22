// The watcher reads a lane, then awaits git and the Done signals before it writes. These cases land another actor's
// write inside that gap (found by the TLA-ts model of the lane state machine) and check the watcher never undoes it.
import { afterEach, beforeEach, expect, test } from "bun:test";

import { claimDone, objectDone, watchTick } from "../src/done-flow.ts";
import { type Lane, Registry, statusOf, withStatus } from "../src/registry.ts";
import { depsFor, fakeClock, newWorld, withState, type World } from "./fakes.ts";

const T0 = Date.parse("2026-01-01T12:00:00.000Z");
const MIN = 60_000;
const lane: Lane = {
  key: "demo-lane",
  title: "demo",
  thread: "chat:team/123",
  pane: "w:p1",
  brief: "/briefs/demo.md",
  done: "merged acme/app#1; closed acme/app#2",
  cwd: "/repo",
  openedAt: new Date(T0 - 60 * MIN).toISOString(),
};

let state: ReturnType<typeof withState>;
let world: World;
const at = (ms: number) => depsFor(world, fakeClock(ms), state.dir);
const current = async () => (await at(T0).registry.read("demo-lane")) ?? lane;
const closedVia = () => world.calls.filter((c) => c[0] === "herdr" && c[2] === "close");
const once = (when: (argv: readonly string[]) => boolean, act: () => Promise<unknown>) => {
  let fired = false;
  world.onRun = async (argv) => {
    if (fired || !when(argv)) return;
    fired = true;
    await act();
  };
};

beforeEach(async () => {
  state = withState();
  world = newWorld();
  await at(T0).registry.write(lane);
});
afterEach(() => state.done());

test("A: an objection that lands while the watcher settles keeps the lane open", async () => {
  await claimDone(at(T0), lane, "merged acme/app#1");
  once(
    (argv) => argv[0] === "git" && argv.includes("status"),
    async () => objectDone(at(T0 + 6 * MIN), await current(), ["changelog entry missing"]),
  );
  await watchTick(at(T0 + 6 * MIN));
  const after = await current();
  expect(statusOf(after)).toBe("not-done");
  expect(after.objection?.reasons).toEqual(["changelog entry missing"]);
  expect(closedVia()).toHaveLength(0);
});

test("B: an owner close between the watcher's list and its write is never undone", async () => {
  await claimDone(at(T0), lane, "merged acme/app#1");
  const deps = at(T0 + MIN);
  const registry = new Registry(state.dir);
  // The owner's close lands right after the watcher took its snapshot of the claim.
  registry.list = async () => {
    const snapshot = await Registry.prototype.list.call(registry);
    const closedAt = new Date(T0 + MIN).toISOString();
    await registry.write(withStatus(await current(), "closed", "closed by owner", closedAt, { closedAt }));
    return snapshot;
  };
  await watchTick({ ...deps, registry });
  const after = await current();
  expect(after.closedAt).toBe(new Date(T0 + MIN).toISOString());
  expect(statusOf(after)).toBe("closed");
});

test("C: a paused lane cannot claim done, so it is never closed while paused", async () => {
  await at(T0).registry.write(withStatus(lane, "paused", "owner said wait", lane.openedAt, { pausedFrom: "working" }));
  expect(await claimDone(at(T0), await current(), "merged acme/app#1")).toStartWith("NOT_CLAIMED demo-lane is paused");
  await watchTick(at(T0 + 6 * MIN));
  expect(statusOf(await current())).toBe("paused");
  expect(closedVia()).toHaveLength(0);
});

test("D: a commit made after the first unpushed check but before the close blocks it", async () => {
  await claimDone(at(T0), lane, "merged acme/app#1");
  once(
    (argv) => argv[0] === "gh",
    async () => {
      world.aheadCount = "1";
    },
  );
  await watchTick(at(T0 + 6 * MIN));
  const after = await current();
  expect(statusOf(after)).toBe("not-done");
  expect(after.objection?.reasons?.[0]).toStartWith("unpushed work in");
  expect(closedVia()).toHaveLength(0);
});

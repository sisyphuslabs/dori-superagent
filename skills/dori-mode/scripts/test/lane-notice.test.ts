import { afterEach, beforeEach, expect, test } from "bun:test";
import { claimDone, objectDone } from "../src/done-flow.ts";
import { freshnessTick } from "../src/freshness.ts";
import type { Lane } from "../src/registry.ts";
import { depsFor, fakeClock, newWorld, sent, withState, type World } from "./fakes.ts";

const start = Date.parse("2026-01-01T12:00:00.000Z");
const now = start + 16 * 60_000;
const lane: Lane = {
  key: "notice-test",
  title: "notices",
  thread: "none",
  pane: "w:p1",
  brief: "/brief",
  done: "Tests pass",
  openedAt: new Date(start).toISOString(),
};
let state: ReturnType<typeof withState>;
let world: World;
const deps = (ms = now) => depsFor(world, fakeClock(ms), state.dir);
const idle = () => {
  world.panes = [{ pane_id: "w:p1", workspace_id: "w", agent: "pi", agent_status: "idle" }];
};

beforeEach(async () => {
  state = withState();
  world = newWorld();
  await deps().registry.write(lane);
});
afterEach(() => state.done());

for (const outcome of ["failed", "unconfirmed", "delivered"]) {
  const prepare = () => {
    if (outcome !== "failed") idle();
    if (outcome === "delivered") world.onEnterStatus = "working";
  };
  for (const action of ["claim", "objection"]) {
    test(`${action} keeps the recorded decision and reports the ${outcome} notice`, async () => {
      prepare();
      const claim = action === "claim";
      const result = claim ? await claimDone(deps(), lane, "tested") : await objectDone(deps(), lane, ["missing test"]);
      const status = claim ? "LANE_DONE_CLAIMED notice-test w:p1 tested" : "LANE_NOT_DONE notice-test missing test";
      expect(result).toBe(outcome === "delivered" ? status : status + `\nLANE_NOTICE notice-test ${action} ${outcome}`);
      expect((await deps().registry.read(lane.key))?.status).toBe(claim ? "done-claimed" : "not-done");
      expect(sent(world)).toHaveLength(outcome === "failed" ? 0 : 1);
    });
  }
  test(`another sweep sees the ${outcome} nudge and never repeats it in the same silence`, async () => {
    prepare();
    const acts = await freshnessTick(deps(), "/home/test");
    expect(acts[0]?.detail).toContain("delivery " + outcome);
    expect(await deps().registry.read(lane.key)).toMatchObject({ lastNudgeAt: now, lastNudgeDelivery: outcome });
    expect(await freshnessTick(deps(now + 1000), "/home/test")).toEqual([]);
    expect(sent(world)).toHaveLength(outcome === "failed" ? 0 : 1);
  });
}

test("an interrupted pane call leaves an unconfirmed attempt across a fresh reader", async () => {
  idle();
  const original = deps();
  const clock = {
    ...original.clock,
    sleep: async () => {
      throw Error("interrupted");
    },
  };
  await expect(freshnessTick({ ...original, clock }, "/home/test")).rejects.toThrow("interrupted");
  expect(await deps().registry.read(lane.key)).toMatchObject({ lastNudgeAt: now, lastNudgeDelivery: "unconfirmed" });
  expect(await freshnessTick(deps(now + 1000), "/home/test")).toEqual([]);
  expect(sent(world)).toHaveLength(1);
});

test("a lane closed while checking delivery stays closed", async () => {
  idle();
  const original = deps();
  const run: typeof original.run = async (...args) => {
    if (args[0][2] === "send-keys") {
      const pending = await original.registry.read(lane.key);
      await original.registry.write({ ...pending!, closedAt: new Date(now).toISOString(), status: "closed" });
    }
    return original.run(...args);
  };
  await freshnessTick({ ...original, run }, "/home/test");
  expect((await deps().registry.read(lane.key))?.status).toBe("closed");
});

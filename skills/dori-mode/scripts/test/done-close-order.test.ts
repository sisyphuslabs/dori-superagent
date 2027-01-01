// The close itself. Once the watcher has verified a lane it tears it down, which takes a while and can fail. These
// cases cover a teardown that is cut short, one lane failing beside others, and what a claim or an objection gets once
// the close has begun.
import { afterEach, beforeEach, expect, test } from "bun:test";

import { claimDone, closeLane, objectDone, watchTick } from "../src/done-flow.ts";
import { type Lane, statusOf, withStatus } from "../src/registry.ts";
import { withActor, withFailure } from "./actors.ts";
import { depsFor, fakeClock, newWorld, sent, withState, type World } from "./fakes.ts";

const T0 = Date.parse("2026-01-01T12:00:00.000Z");
const MIN = 60_000;
const lane: Lane = {
  key: "demo-lane",
  title: "demo",
  thread: "chat:team/demo",
  pane: "w:p1",
  brief: "/briefs/demo.md",
  done: "merged acme/app#1; closed acme/app#2",
  cwd: "/repo",
  openedAt: new Date(T0 - 60 * MIN).toISOString(),
};

let state: ReturnType<typeof withState>;
let world: World;
const at = (ms: number) =>
  depsFor(world, fakeClock(ms), state.dir, { hooks: { threadDone: ["notify", "{thread}", "{text}"] } });
const stored = async (key = lane.key) => (await at(T0).registry.read(key)) ?? lane;
const closedVia = () =>
  world.calls.filter((c) => c[0] === "herdr" && (c[1] === "pane" || c[1] === "tab") && c[2] === "close");
const threadHook = (thread?: string) => (argv: readonly string[]) =>
  argv[0] === "notify" && (thread === undefined || argv[1] === thread);
/** The record a cut-short close leaves behind: claimed at T0, verified a minute later, nothing torn down. */
const cutShort = async (): Promise<{ claimed: Lane; verified: Lane }> => {
  await claimDone(at(T0), lane, "merged acme/app#1");
  const claimed = await stored();
  const verified = withStatus(
    claimed,
    "verified-done",
    "Done signals read back live",
    new Date(T0 + MIN).toISOString(),
  );
  await at(T0).registry.write(verified);
  return { claimed, verified };
};

beforeEach(async () => {
  state = withState();
  world = newWorld();
  await at(T0).registry.write(lane);
});
afterEach(() => state.done());

test("a close that is cut short is named once, a window later, and left for someone to close by hand", async () => {
  await claimDone(at(T0), lane, "merged acme/app#1");
  // The thread hook throws mid-teardown. The error costs the tick nothing it had already said.
  const lines = await watchTick(withFailure(at(T0 + 6 * MIN), threadHook(), "hook died"));
  expect(statusOf(await stored())).toBe("verified-done");
  expect(lines[0]).toStartWith("LANE_DONE_CLAIMED demo-lane");
  expect(lines[1]).toStartWith("LANE_WATCH_WARN demo-lane");
  expect(lines).toHaveLength(2);
  const stuck = new Set<string>();
  // Inside the window the close may still be running somewhere, so nothing is said yet.
  expect(await watchTick(at(T0 + 7 * MIN), stuck)).toEqual([]);
  const named = await watchTick(at(T0 + 12 * MIN), stuck);
  expect(named).toHaveLength(1);
  expect(named[0]).toStartWith("LANE_CLOSE_STUCK demo-lane");
  expect(await watchTick(at(T0 + 13 * MIN), stuck)).toEqual([]);
  // The watcher does not close the lane again, and a watcher started later names it again.
  expect(statusOf(await stored())).toBe("verified-done");
  expect(closedVia()).toHaveLength(0);
  expect((await watchTick(at(T0 + 13 * MIN)))[0]).toStartWith("LANE_CLOSE_STUCK demo-lane");
  // The way out that the line names: a close by hand.
  expect((await closeLane(at(T0 + 14 * MIN), await stored(), "closed by the lead")).closed).toBe(true);
  expect(statusOf(await stored())).toBe("closed");
});

test("a lane whose close fails costs the tick neither the lines before it nor the lanes after it", async () => {
  const other: Lane = { ...lane, key: "other-lane", thread: "chat:team/other", pane: "w:p2" };
  await at(T0).registry.write(other);
  await claimDone(at(T0), lane, "merged acme/app#1");
  await claimDone(at(T0), other, "merged acme/app#1");
  // The thread hook of whichever lane the tick reaches first throws, so the other lane is always still to come.
  let failedThread = "";
  const firstHook = (argv: readonly string[]) => {
    if (argv[0] !== "notify") return false;
    failedThread ||= argv[1] ?? "";
    return argv[1] === failedThread;
  };
  const lines = await watchTick(withFailure(at(T0 + 6 * MIN), firstHook, "hook died"));
  const [failed, healthy] = failedThread === lane.thread ? [lane, other] : [other, lane];
  expect(lines.filter((line) => line.startsWith("LANE_DONE_CLAIMED"))).toHaveLength(2);
  expect(lines.filter((line) => line.startsWith(`LANE_WATCH_WARN ${failed.key}`))).toHaveLength(1);
  expect(lines.filter((line) => line.startsWith(`LANE_CLOSED ${healthy.key}`))).toHaveLength(1);
  expect(statusOf(await stored(healthy.key))).toBe("closed");
  expect(statusOf(await stored(failed.key))).toBe("verified-done");
});

test("a Done signal that stops reading back between the verification and the close becomes the objection", async () => {
  await claimDone(at(T0), lane, "merged acme/app#1");
  // Both signals read back for the verification; the pull request is reopened before the close reads them again.
  let reads = 0;
  const reopens = async () => {
    world.prState = "OPEN";
  };
  const lines = await watchTick(withActor(at(T0 + 6 * MIN), (argv) => argv[0] === "gh" && ++reads === 3, reopens));
  expect(lines.at(-1)).toStartWith("LANE_NOT_DONE demo-lane");
  // The watcher's own objection lands although the lane is verified, where anyone else's would be refused.
  const after = await stored();
  expect(after.history?.map((entry) => entry.status)).toEqual(["done-claimed", "verified-done", "not-done"]);
  // The reopened pull request is the reason; the issue, which still reads back, is not.
  expect(after.objection?.reasons).toHaveLength(1);
  expect(after.objection?.reasons[0]).toContain("acme/app#1");
  expect(closedVia()).toHaveLength(0);
});

test("the stuck notice belongs to one verification, and is not given for a lane closed since the tick listed it", async () => {
  const { verified } = await cutShort();
  const stuck = new Set<string>();
  expect(await watchTick(at(T0 + 7 * MIN), stuck)).toHaveLength(1);
  // Reopened and verified once more, and cut short once more: the same watcher names the lane again.
  const stamp = (min: number) => new Date(T0 + min * MIN).toISOString();
  const reopened = withStatus(verified, "not-done", "tests red", stamp(8));
  const again = withStatus(reopened, "verified-done", "Done signals read back live", stamp(9));
  await at(T0).registry.write(again);
  const deps = at(T0 + 15 * MIN);
  const listed = await deps.registry.list();
  expect(await watchTick(deps, stuck)).toHaveLength(1);
  // A tick of another watcher still holds that list when the lead closes the lane by hand: it says nothing.
  deps.registry.list = async () => listed;
  expect((await closeLane(at(T0 + 16 * MIN), again, "closed by the lead")).closed).toBe(true);
  expect(await watchTick(deps)).toEqual([]);
});

test("a close by hand that finds a Done signal dead on a verified lane reopens the lane", async () => {
  const { verified } = await cutShort();
  // Since the close was cut short, the pull request was reopened.
  world.prState = "OPEN";
  const r = await closeLane(at(T0 + 20 * MIN), verified, "closed by the lead");
  expect(r.closed).toBe(false);
  expect(r.lines.at(-2)).toStartWith("REFUSED demo-lane");
  expect(r.lines.at(-1)).toStartWith("LANE_NOT_DONE demo-lane");
  // Not done and no longer closing: the lane takes a claim again. Refused there, no command could have moved it.
  const reopened = await stored();
  expect(statusOf(reopened)).toBe("not-done");
  expect(reopened.objection?.reasons).toHaveLength(1);
  expect(reopened.objection?.reasons[0]).toContain("acme/app#1");
  const again = await claimDone(at(T0 + 30 * MIN), await stored(), "merged acme/app#3");
  expect(again).toStartWith("LANE_DONE_CLAIMED demo-lane");
});

test("an objection to a lane that is already closing is refused instead of answered as kept", async () => {
  world.panes = [{ pane_id: "w:p1", workspace_id: "w", agent: "pi", agent_status: "idle" }];
  await claimDone(at(T0), lane, "merged acme/app#1");
  let answer = "";
  // The objection arrives during the teardown, after the watcher marked the lane verified.
  const objects = async () => {
    answer = await objectDone(at(T0 + 6 * MIN), await stored(), ["changelog entry missing"]);
  };
  const lines = await watchTick(withActor(at(T0 + 6 * MIN), threadHook(), objects));
  expect(lines.at(-1)).toStartWith("LANE_CLOSED demo-lane");
  expect(answer).toStartWith("REFUSED demo-lane");
  const closed = await stored();
  expect(statusOf(closed)).toBe("closed");
  expect(closed.objection).toBeUndefined();
  expect(sent(world).some((text) => text.startsWith("[LEAD] not done"))).toBe(false);
  // The same answer once the lane is closed, and the closed record is left as it was.
  expect(await objectDone(at(T0 + 8 * MIN), closed, ["too late"])).toStartWith("REFUSED demo-lane");
  expect(await stored()).toEqual(closed);
});

test("a claim or an objection built on a copy from before the verification is refused all the same", async () => {
  // The command read the lane while it was still claimed; the watcher verified it before the command wrote.
  const { claimed, verified } = await cutShort();
  expect(await claimDone(at(T0 + 7 * MIN), claimed, "merged acme/app#1, again")).toStartWith("NOT_CLAIMED demo-lane");
  expect(await objectDone(at(T0 + 7 * MIN), claimed, ["too late"])).toStartWith("REFUSED demo-lane");
  expect(await stored()).toEqual(verified);
});

test("the closed record lands on top of a status change made during the teardown", async () => {
  await claimDone(at(T0), lane, "merged acme/app#1");
  // The lead closes by hand; someone else's objection is recorded while the thread hook runs.
  const objects = async () => objectDone(at(T0 + MIN), await stored(), ["changelog entry missing"]);
  const r = await closeLane(withActor(at(T0 + MIN), threadHook(), objects), await stored(), "closed by the lead");
  expect(r.closed).toBe(true);
  expect((await stored()).history?.map((entry) => entry.status)).toEqual(["done-claimed", "not-done", "closed"]);
});

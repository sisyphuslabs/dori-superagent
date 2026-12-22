// A lane record is read, then written back after an await: git, the Done signals, a send into the pane. Each case lands
// another actor's status change inside that gap and checks that it is still there afterwards.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";

import type { DoriConfig } from "../src/config.ts";
import { claimDone, objectDone, watchTick } from "../src/done-flow.ts";
import { freshnessTick } from "../src/freshness.ts";
import { pauseLane, resumeLane } from "../src/pause.ts";
import { type Lane, sessionFields, statusOf, withStatus } from "../src/registry.ts";
import { withActor, withWriterAfterRead } from "./actors.ts";
import { depsFor, fakeClock, newWorld, sent, withState, type World } from "./fakes.ts";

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
const notify = ["notify", "{thread}", "{text}"];
const REPORT = "[REPORT] demo-lane | milestone | tests green";
const idlePane = (agent: string) => [{ pane_id: "w:p1", workspace_id: "w", agent, agent_status: "idle" }];

let state: ReturnType<typeof withState>;
let world: World;
const at = (ms: number, hooks: DoriConfig["hooks"] = { threadDone: notify }) =>
  depsFor(world, fakeClock(ms), state.dir, { hooks });
const stored = async (key = lane.key) => (await at(T0).registry.read(key)) ?? lane;
const closedVia = () =>
  world.calls.filter((c) => c[0] === "herdr" && (c[1] === "pane" || c[1] === "tab") && c[2] === "close");
const lead =
  (ms: number, key = lane.key) =>
  async () =>
    objectDone(at(ms), await stored(key), ["changelog entry missing"]);

beforeEach(async () => {
  state = withState();
  world = newWorld();
  await at(T0).registry.write(lane);
});
afterEach(() => state.done());

test("the registry refuses a copy read before another status change and keeps what is stored", async () => {
  const registry = at(T0).registry;
  const copy = await stored();
  const now = new Date(T0).toISOString();
  const objected = withStatus(copy, "not-done", "tests red", now);
  // `copy` was read before the objection: neither a field edit nor a status change built on it may land.
  const answers = [
    await registry.write(objected),
    await registry.write({ ...copy, lastNudgeAt: T0 }),
    await registry.write(withStatus(copy, "verified-done", "signals read back", now)),
  ];
  expect(await stored()).toEqual(objected);
  expect(answers).toEqual([true, false, false]);
  // A copy that carries the stored history is current, with or without an entry of its own.
  expect(await registry.write({ ...objected, lastNudgeAt: T0 })).toBe(true);
  expect((await stored()).lastNudgeAt).toBe(T0);
  // A stored file that cannot be parsed has no history to compare with: the write replaces it, as it always did.
  writeFileSync(registry.path(lane.key), "{ not json");
  expect(await registry.write(copy)).toBe(true);
  expect(await stored()).toEqual(copy);
  // Nor has a record whose history is not a list, on the stored side or on the copy's.
  writeFileSync(registry.path(lane.key), JSON.stringify({ ...copy, history: "edited by hand" }));
  expect(await registry.write({ ...(await stored()), lastNudgeAt: T0 })).toBe(true);
});

test("an objection that lands while the watcher reads the Done signals back keeps the lane open", async () => {
  await claimDone(at(T0), lane, "merged acme/app#1");
  const lines = await watchTick(withActor(at(T0 + 6 * MIN), (argv) => argv[0] === "gh", lead(T0 + 6 * MIN)));
  // The watcher announced the claim and then stood down: no objection of its own, no close and no error.
  expect(lines).toEqual(["LANE_DONE_CLAIMED demo-lane w:p1 merged acme/app#1"]);
  const after = await stored();
  expect(statusOf(after)).toBe("not-done");
  expect(after.objection?.reasons).toEqual(["changelog entry missing"]);
  expect(closedVia()).toHaveLength(0);
  // The watcher stops at its refused write: the two signals are read once, not a second time for a close.
  expect(world.calls.filter((c) => c[0] === "gh")).toHaveLength(2);
});

test("an objection to a lane still waiting its turn in the tick is not undone by the claim notice", async () => {
  const other: Lane = { ...lane, key: "other-lane", pane: "w:p2" };
  await at(T0).registry.write(other);
  await claimDone(at(T0), lane, "merged acme/app#1");
  await claimDone(at(T0), other, "merged acme/app#1");
  // The watcher lists both lanes and settles the first; the lead objects to the one it has not announced yet.
  let waiting = "";
  const objects = async () => {
    waiting = (await at(T0).registry.list()).find((l) => l.claim?.emitted === false)?.key ?? "";
    await lead(T0 + 6 * MIN, waiting)();
  };
  const lines = await watchTick(withActor(at(T0 + 6 * MIN), (argv) => argv[0] === "gh", objects));
  expect([lane.key, other.key]).toContain(waiting);
  // Only the settled lane's claim is announced: the other one was objected to before the watcher reached it, and the
  // watcher left it without an error.
  expect(lines.filter((line) => line.startsWith("LANE_DONE_CLAIMED"))).toHaveLength(1);
  expect(lines.filter((line) => line.startsWith("LANE_WATCH_WARN"))).toEqual([]);
  const after = await stored(waiting);
  expect(statusOf(after)).toBe("not-done");
  expect(after.objection?.reasons).toEqual(["changelog entry missing"]);
  expect(closedVia()).toHaveLength(1);
});

test("the watcher's own objection stands down when the lead objected while it checked", async () => {
  world.panes = idlePane("pi");
  world.aheadCount = "2";
  await claimDone(at(T0), lane, "merged acme/app#1");
  // The watcher is about to object to the unpushed commits; the lead's objection lands during its git read.
  const lines = await watchTick(withActor(at(T0 + 6 * MIN), (argv) => argv.includes("rev-list"), lead(T0 + 6 * MIN)));
  expect((await stored()).objection?.reasons).toEqual(["changelog entry missing"]);
  // It announced the claim and said nothing else: no objection of its own, and no error.
  expect(lines).toEqual(["LANE_DONE_CLAIMED demo-lane w:p1 merged acme/app#1"]);
  expect(sent(world).filter((text) => text.startsWith("[LEAD] not done"))).toHaveLength(1);
  // It stopped at the unpushed work and never went on to read the Done signals.
  expect(world.calls.filter((c) => c[0] === "gh")).toHaveLength(0);
});

test("a claim made from an older copy lands on top of an objection recorded since", async () => {
  const copy = await stored();
  await objectDone(at(T0), copy, ["tests red"]);
  expect(await claimDone(at(T0 + MIN), copy, "merged acme/app#1")).toStartWith("LANE_DONE_CLAIMED demo-lane");
  expect((await stored()).history?.map((entry) => entry.status)).toEqual(["not-done", "done-claimed"]);
});

test("a claim lands on top of an objection recorded between its read of the lane and its write", async () => {
  // The objection is recorded right after the claim read the lane, so the claim's first write is refused.
  let objected = false;
  const registry = withWriterAfterRead(state.dir, async (read) => {
    objected = true;
    await objectDone(at(T0), read ?? lane, ["tests red"]);
  });
  const claimed = await claimDone({ ...at(T0 + MIN), registry }, lane, "merged acme/app#1");
  expect(objected).toBe(true);
  expect(claimed).toStartWith("LANE_DONE_CLAIMED demo-lane");
  expect((await stored()).history?.map((entry) => entry.status)).toEqual(["not-done", "done-claimed"]);
});

test("a claim that had to start over tells the session on record, with the deadline of the claim as written", async () => {
  world.panes = [...idlePane("pi"), { pane_id: "w:p2", workspace_id: "w", agent: "pi", agent_status: "idle" }];
  const clock = fakeClock(T0 + MIN);
  const deps = depsFor(world, clock, state.dir);
  // Right after the claim read the lane, the lane moves to another session and an objection changes its status. Two
  // minutes pass before the claim gets to write.
  const registry = withWriterAfterRead(state.dir, async (read) => {
    const moved = { ...(read ?? lane), ...sessionFields({ runtime: "herdr", id: "w:p2" }) };
    await at(T0).registry.write(withStatus(moved, "not-done", "tests red", new Date(T0).toISOString()));
    clock.at = T0 + 3 * MIN;
  });
  await claimDone({ ...deps, registry }, lane, "merged acme/app#1");
  const texts = world.calls.filter((c) => c[2] === "send-text");
  expect(texts.map((c) => c[3])).toEqual(["w:p2"]);
  // The claim carries the time it was written at, and the window the session is told about runs from there.
  expect((await stored()).claim?.at).toBe(new Date(T0 + 3 * MIN).toISOString());
  const closesAt = new Date(T0 + (3 + deps.config.closeAfterMin) * MIN).toISOString().slice(11, 16);
  expect(texts[0]?.[4]).toContain(`closes automatically at ${closesAt}Z`);
});

test.each([
  // The nudge: the claim lands while the text is being sent into the pane and its delivery confirmed.
  { gap: "delivers its nudge", patch: {}, hooks: {}, when: (argv: readonly string[]) => argv[2] === "send-keys" },
  // The thread post: nudged already, its report seen on the tick before, and the claim lands while the hook posts it.
  {
    gap: "posts the lane's report to its thread",
    patch: { lastNudgeAt: T0, lastSeenReport: REPORT },
    hooks: { threadReply: notify },
    when: (argv: readonly string[]) => argv[0] === "notify",
  },
])("a done claim that lands while freshness $gap is still claimed afterwards", async ({ patch, hooks, when }) => {
  world.panes = idlePane("pi");
  world.onEnterStatus = "working";
  world.screen = `${REPORT}\n❯ `;
  await at(T0).registry.write({ ...lane, ...patch });
  const now = T0 + 16 * MIN;
  const claims = async () => claimDone(at(now), await stored(), "merged acme/app#1");
  await freshnessTick(withActor(at(now, hooks), when, claims), "/home/test");
  // The gap was really crossed: the nudge went into the pane, or the report reached the thread hook.
  const nudged = sent(world).some((text) => !text.startsWith("[LEAD] done claim recorded"));
  const crossed = hooks.threadReply ? world.calls.some((c) => c[0] === "notify") : nudged;
  expect(crossed).toBe(true);
  const after = await stored();
  expect(statusOf(after)).toBe("done-claimed");
  expect(after.claim?.evidence).toBe("merged acme/app#1");
});

test.each([
  { act: pauseLane, start: {}, screens: ["❯ ", "Goal paused\n❯ "], sends: "/goal pause", refused: "goal paused, but" },
  {
    act: resumeLane,
    start: { status: "paused", pausedFrom: "working" } as const,
    screens: ["Goal paused\n❯ ", "Goal active\n❯ "],
    sends: "/goal resume",
    refused: "goal resumed, but",
  },
])("$sends keeps a claim that lands while the goal command is confirmed, and says so", async (row) => {
  world.panes = idlePane("omo");
  world.screens = [...row.screens];
  await at(T0).registry.write({ ...lane, ...row.start });
  const copy = await stored();
  const claim = { at: new Date(T0 + MIN).toISOString(), evidence: "merged acme/app#1", emitted: false };
  const claims = async () =>
    at(T0).registry.write(withStatus(await stored(), "done-claimed", claim.evidence, claim.at, { claim }));
  const deps = withActor(at(T0 + MIN), (argv) => argv[2] === "send-keys", claims);
  const r = await row.act(deps, copy, "owner said wait");
  // Exit 3 as for an unconfirmed goal command, but this line says the command took effect and the record did not.
  expect(r.code).toBe(3);
  expect(r.lines[0]).toStartWith(`${row.act === pauseLane ? "PAUSE" : "RESUME"}_UNVERIFIED demo-lane ${row.refused}`);
  expect(sent(world)).toEqual([row.sends]);
  expect(statusOf(await stored())).toBe("done-claimed");
});

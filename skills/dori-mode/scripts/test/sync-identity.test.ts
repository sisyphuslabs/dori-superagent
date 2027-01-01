import { afterEach, beforeEach, expect, test } from "bun:test";
import { sessionDirFor } from "../src/session-id.ts";
import { syncRegistry } from "../src/sync.ts";
import { depsFor, fakeClock, newWorld, withState } from "./fakes.ts";
import { hcTerm } from "./hc-runner.ts";

const id = "01a11440-ee81-7f90-b2ed-dcc7d51a0adf";
const other = "01a10000-0000-7000-8000-000000000000";
const lane = {
  title: "work",
  thread: "thread",
  brief: "/brief",
  done: "checked",
  cwd: "/repo",
  openedAt: "2026-01-01T12:00:00Z",
};
let state: ReturnType<typeof withState>;
beforeEach(() => {
  state = withState();
});
afterEach(() => state.done());

const fixture = async (command = "omo") => {
  const world = newWorld();
  world.terminals = { t1: hcTerm({ pid: 101 }), t2: hcTerm({ pid: 102 }) };
  const deps = depsFor(world, fakeClock(0), state.dir, { runtime: "hc" });
  for (const key of ["t1", "t2"]) {
    await deps.registry.write({ ...lane, key, sessionRef: { runtime: "hc", id: key } });
  }
  const run = async (argv: readonly string[]) => {
    if (argv[0] !== "ps") return deps.run(argv);
    const out = argv[1] === "-A" ? `101 1 ${command}\n102 1 omo` : "2026-01-01T12:00:00Z";
    return { code: 0, out, err: "" };
  };
  const dir = sessionDirFor(deps.config.sessionsDir, lane.cwd);
  await Bun.write(`${dir}/2026-01-01T12-00-01-000Z_${id}.jsonl`, "");
  return { ...deps, run };
};

test("two agents starting near one file cannot both adopt it through sync --write", async () => {
  const deps = await fixture();
  const result = await syncRegistry(deps, true);
  expect(result.rows.map((row) => row.session)).toEqual(Array(2).fill(`${id} (start-time candidate)`));
  expect((await deps.registry.open()).map((row) => row.session)).toEqual([undefined, undefined]);
  expect(result.written).toBe(0);
});

test("only direct evidence can replace a recorded session, and only with --write", async () => {
  const deps = await fixture(`omo --session ${id}`);
  for (const key of ["t1", "t2"]) {
    await deps.registry.write({
      ...lane,
      key,
      sessionRef: { runtime: "hc", id: key },
      session: other,
      sessionVia: "argv",
    });
  }
  const preview = await syncRegistry(deps, false);
  expect(preview.drift.some((line) => line.includes("t1") && line.includes("t2") && line.includes(other))).toBe(true);
  expect((await deps.registry.read("t1"))?.session).toBe(other);
  const applied = await syncRegistry(deps, true);
  expect(applied.written).toBe(1);
  expect(await deps.registry.read("t1")).toMatchObject({ session: id, sessionVia: "argv" });
  expect(await deps.registry.read("t2")).toMatchObject({ session: other, sessionVia: "argv" });
  expect(applied.rows.find((row) => row.key === "t2")?.session).toContain(other);
});

test("direct evidence upgrades a previously inferred ID once, even when the ID is unchanged", async () => {
  const deps = await fixture(`omo --session ${id}`);
  await deps.registry.write({
    ...lane,
    key: "t1",
    sessionRef: { runtime: "hc", id: "t1" },
    session: id,
    sessionVia: "start-time",
  });
  expect((await syncRegistry(deps, true)).written).toBe(1);
  expect(await deps.registry.read("t1")).toMatchObject({ session: id, sessionVia: "argv" });
  expect((await syncRegistry(deps, true)).written).toBe(0);
});

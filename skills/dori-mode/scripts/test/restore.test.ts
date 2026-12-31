import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { restoreLanes } from "../src/restore.ts";
import { run as realRun, type Runner } from "../src/run.ts";
import { PS_ARGV, sessionDirFor } from "../src/session-id.ts";
import { done, herdr, lane, plain, restoreWorld, type RestoreWorld, sid, starts } from "./restore-world.ts";

// After a reboot the panes are gone, or hold what herdr put there itself (restore-herdr.test.ts), while the registry still
// names the lanes in them. The login unit, a periodic check and a person may all run dori restore.
let w: RestoreWorld;
beforeEach(() => {
  w = restoreWorld();
});
afterEach(() => w.state.done());

const cwdOf = (dir: string) => sessionDirFor(join(w.state.dir, "sessions"), dir);

test("every lane comes back with its own command in its own session, however often restore runs, and is sent no text", async () => {
  await w.register(...[1, 2, 3, 4].map((n) => lane(n)));
  const d = herdr(w, []);
  const first = await restoreLanes(d);
  const second = await restoreLanes(d);

  expect(first.exitCode).toBe(0);
  expect(plain(first.lines)).toEqual([
    "OPENED lane-1",
    "OPENED lane-2",
    "OPENED lane-3",
    "OPENED lane-4",
    "SAY_GO_ON lane-1 lane-2 lane-3 lane-4 (no text was sent; one that does not go on by itself needs a word)",
  ]);
  expect(starts(w).toSorted()).toEqual([1, 2, 3, 4].map((n) => `omo --model m1 --session ${sid(n)}`));
  expect([second.exitCode, ...plain(second.lines)]).toEqual([
    0,
    "LIVE lane-1",
    "LIVE lane-2",
    "LIVE lane-3",
    "LIVE lane-4",
  ]);
  const stored = await d.registry.read("lane-1");
  expect(stored).toMatchObject({ session: sid(1), sessionRef: { runtime: "herdr" }, pane: stored?.sessionRef?.id });
  expect(stored?.history?.at(-1)?.note).toBe(`reopened in herdr:${stored?.pane}`);
});

test("a lane that is alive, paused, finished or closed is not opened; a paused one is when asked", async () => {
  const status = (n: number, s: "paused" | "done-claimed" | "closed") => lane(n, { status: s });
  await w.register(lane(1), status(2, "paused"), status(3, "done-claimed"), status(4, "closed"));
  const d = herdr(w, [{ id: "w1:p1", cmd: `omo --model m1 --session ${sid(1)}` }]);
  expect(await restoreLanes(d)).toEqual({
    exitCode: 0,
    lines: [
      "LIVE lane-1 herdr:w1:p1",
      "SKIPPED lane-2 is paused; dori restore --paused opens it",
      "SKIPPED lane-3 is done-claimed",
    ],
  });
  expect(starts(w)).toEqual([]);
  expect((await restoreLanes(d, { paused: true })).lines).toEqual([
    "LIVE lane-1 herdr:w1:p1",
    "SKIPPED lane-3 is done-claimed",
    "OPENED lane-2 herdr:w1:p51, still paused: dori resume ends that",
  ]);
});

test("what is in doubt is named, the exit code says so, and the other lanes come back", async () => {
  const { session: _none, ...lost } = lane(1);
  const { model: _model, ...adopted } = lane(2);
  w.hands.table = `77 1 omo --session ${sid(3)}\n78 1 omo-host You are the lane-9 lane; report as`;
  mkdirSync(cwdOf("/elsewhere"), { recursive: true });
  writeFileSync(join(cwdOf("/elsewhere"), `2026-01-01T11-30-00-000Z_${sid(4)}.jsonl`), "{}\n");
  const { sessionRef: _ref, pane: _pane, ...nowhere } = lane(5);
  await w.register(lost, adopted, lane(3), lane(4), nowhere, lane(7));
  const r = await restoreLanes(herdr(w, []));
  expect(r.exitCode).toBe(1);
  expect(r.lines.slice(0, 6)).toEqual([
    "LEFT lane-1: no session is surely its own",
    "LEFT lane-2: it was adopted, so the command to open it with is not known",
    "LEFT lane-3: its session is open as pid 77, not in its own terminal",
    "LEFT lane-4: its session belongs to another folder than /repo; correct its cwd in the registry",
    "LEFT lane-5: it has no terminal on record",
    "OPENED lane-7 herdr:w1:p51",
  ]);
  expect(starts(w)).toHaveLength(1);
});

test("a lane on hc is named and nothing is asked of hc, sent or changed", async () => {
  const onHc = (n: number, over = {}) => lane(n, { pane: "t1", sessionRef: { runtime: "hc", id: "t1" }, ...over });
  await w.register(onHc(1), onHc(2, { status: "paused" }), onHc(3, { status: "done-claimed" }));
  const d = herdr(w, []);
  const before = await d.registry.read("lane-1");
  expect(await restoreLanes(d)).toEqual({
    exitCode: 1,
    lines: [
      "LEFT lane-1: it lives in hc; restore opens herdr lanes only, so far",
      "SKIPPED lane-2 is paused; dori restore --paused opens it",
      "SKIPPED lane-3 is done-claimed",
    ],
  });
  expect(w.world.calls.filter((c) => c[0] === "hc")).toEqual([]);
  expect(starts(w)).toEqual([]);
  expect(await d.registry.read("lane-1")).toEqual(before);
});

test("lanes that share a session guessed by start time each get the one that names them", async () => {
  await w.register(...[1, 2].map((n) => lane(n, { session: sid(1), sessionVia: "start-time" })));
  for (const n of [1, 2]) w.sessionFile(n, `You are the lane-${n} lane; report as the brief says.`);
  await restoreLanes(herdr(w, []));
  const sessions = starts(w).map((line) => line.split(" ")[4]);
  expect(sessions.toSorted()).toEqual([sid(1), sid(2)]);
});

test("a session someone opens by hand while its pane is being made is not opened a second time", async () => {
  await w.register(lane(1));
  const d = herdr(w, []);
  const run: Runner = async (argv, opts) => {
    if (argv[2] === "create") w.hands.table = `77 1 omo --session ${sid(1)}`;
    return d.run(argv, opts);
  };
  expect(await restoreLanes({ ...d, run })).toEqual({
    exitCode: 1,
    lines: ["LEFT lane-1: its session is open as pid 77"],
  });
  expect(starts(w)).toEqual([]);
  expect(done(w, "close")).toEqual(["w1:p51"]);
  expect((await d.registry.read("lane-1"))?.pane).toBe("w1:p1");
});

test("a lane closed or paused while its pane is being made is not started", async () => {
  await w.register(lane(1), lane(2));
  const d = herdr(w, []);
  const run: Runner = async (argv, opts) => {
    if (argv[2] === "create") await w.register(lane(1, { status: "closed" }), lane(2, { status: "paused" }));
    return d.run(argv, opts);
  };
  const r = await restoreLanes({ ...d, run });
  expect(r.lines.toSorted()).toEqual(["LEFT lane-1: was closed meanwhile", "LEFT lane-2: is paused by now"]);
  expect(starts(w)).toEqual([]);
  expect((await d.registry.read("lane-1"))?.status).toBe("closed");
});

test("an agent that never shows leaves no pane behind, however often restore runs", async () => {
  await w.register(lane(1));
  const d = herdr(w, []);
  const run: Runner = async (argv, opts) =>
    argv[2] === "run" ? { code: 0, out: JSON.stringify({ result: {} }), err: "" } : d.run(argv, opts);
  for (let i = 1; i <= 2; i++) {
    const r = await restoreLanes({ ...d, run });
    expect([r.exitCode, r.lines[0]]).toEqual([
      1,
      `LEFT lane-1: its agent did not show in 20 s; herdr:w1:p5${i} is closed, back at the shell`,
    ]);
    expect(done(w, "close").at(-1)).toBe(`w1:p5${i}`);
  }
});

test("a second restore is refused while one is at work, and one that was cut off holds nothing", async () => {
  await w.register(lane(1));
  const d = herdr(w, []);
  let second: Awaited<ReturnType<typeof restoreLanes>> | undefined;
  const run: Runner = async (argv, opts) => {
    if (argv[2] === "create") second = await restoreLanes(d);
    return d.run(argv, opts);
  };
  expect((await restoreLanes({ ...d, run })).exitCode).toBe(0);
  expect(second).toEqual({ exitCode: 1, lines: ["RUNNING another dori restore is at work in this home"] });
  expect(starts(w)).toHaveLength(1);
});

test("herdr that never answers ends the run with one line, and every call has an end", async () => {
  await w.register(lane(1));
  const d = herdr(w, []);
  const limits = new Set<number | undefined>();
  const run: Runner = async (_argv, opts) => {
    limits.add(opts?.timeoutMs);
    return { code: 1, out: "", err: "no server" };
  };
  const r = await restoreLanes({ ...d, run });
  expect([r.exitCode, r.lines.length]).toEqual([1, 1]);
  expect(r.lines[0]).toStartWith("RESTORE herdr does not answer: ");
  expect([...limits]).toEqual([20_000]);
});

test("herdr that hangs is waited for about a minute, not for a call's time in each try", async () => {
  await w.register(lane(1));
  const d = herdr(w, []);
  let now = 0;
  const run: Runner = async (_argv, opts) => {
    now += opts?.timeoutMs ?? 0;
    return { code: 124, out: "", err: "timed out" };
  };
  await restoreLanes({ ...d, run, clock: { now: () => now, sleep: async (ms) => void (now += ms) } });
  expect(now).toBeLessThanOrEqual(90_000);
});

test("a -- before the prompt goes with it, so the session is not read as text", async () => {
  await w.register(lane(1));
  const d = herdr(w, []);
  await restoreLanes({ ...d, config: { ...d.config, agentCommand: ["omo", "--model", "{model}", "--", "{prompt}"] } });
  expect(starts(w)).toEqual([`omo --model m1 --session ${sid(1)}`]);
});

test("only this user's processes count: another user's lane can have the same key", () => {
  expect([...PS_ARGV].slice(0, 3)).toEqual(["ps", "-U", String(process.getuid?.())]);
});

test("dori restore --dry-run reads a home, changes nothing and says so by its exit code", async () => {
  const home = w.state.dir;
  const fake = join(home, "herdr");
  writeFileSync(
    fake,
    '#!/bin/sh\n[ "$2" = list ] && echo \'{"result":{"panes":[]}}\' && exit 0\necho pane_not_found >&2\nexit 1\n',
  );
  chmodSync(fake, 0o755);
  const config = join(home, "config.json");
  writeFileSync(
    config,
    JSON.stringify({ stateDir: home, sessionsDir: join(home, "sessions"), defaultCwd: "/repo", runtime: "herdr" }),
  );
  await w.register(lane(1));
  const cli = join(import.meta.dir, "../src/cli.ts");
  const env = ["env", `PATH=${home}:/usr/bin:/bin`, `HOME=${home}`, `DORI_CONFIG=${config}`];
  const r = await realRun([...env, process.execPath, cli, "restore", "--dry-run"], { timeoutMs: 20_000 });
  expect(r).toMatchObject({ code: 0, out: `WOULD_OPEN lane-1 session=${sid(1)}\nRESTORE_OK` });
});

test("a lane closed while its agent starts leaves no pane, and one that waits at a prompt says so when it is up", async () => {
  await w.register(lane(1), lane(2));
  const d = herdr(w, [{ id: "w1:p2", cmd: `omo --model m1 --session ${sid(2)}`, status: "blocked" }]);
  const run: Runner = async (argv, opts) => {
    const answer = await d.run(argv, opts);
    if (argv[2] === "run") await w.register(lane(1, { status: "closed" }));
    return answer;
  };
  const r = await restoreLanes({ ...d, run });
  expect(r.lines).toEqual(["LIVE lane-2 herdr:w1:p2 blocked", "LEFT lane-1: was closed meanwhile"]);
  expect(done(w, "close")).toEqual(["w1:p51"]);
});

test("a process table that ends too early opens nothing", async () => {
  await w.register(lane(1));
  const d = herdr(w, []);
  const run: Runner = async (argv, opts) =>
    argv[0] === "ps" ? { code: 124, out: "1 0 /sbin/init", err: "" } : d.run(argv, opts);
  await expect(restoreLanes({ ...d, run })).rejects.toThrow("the processes cannot be read: ps exited 124");
  expect(starts(w)).toEqual([]);
});

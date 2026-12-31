import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { Lane } from "../src/registry.ts";
import type { RestoreDeps } from "../src/restore.ts";
import type { Runner } from "../src/run.ts";
import { sessionDirFor } from "../src/session-id.ts";
import { depsFor, fakeClock, newWorld, withState } from "./fakes.ts";

const T0 = Date.parse("2026-01-01T12:00:00.000Z");
export const sid = (n: number) => `0000000${n}-0000-4000-8000-000000000000`;

/** Report lines in order of their text and without pane ids: lanes open side by side, so which gets which id is chance. */
export const plain = (lines: readonly string[]): string[] =>
  lines.map((l) => l.replace(/ herdr:w1:p\d+/, "")).toSorted();

export const lane = (n: number, over: Partial<Lane> = {}): Lane => ({
  key: `lane-${n}`,
  title: `lane ${n}`,
  thread: "none",
  brief: "/b.md",
  done: "merged acme/app#1",
  cwd: "/repo",
  model: "m1",
  session: sid(n),
  sessionRef: { runtime: "herdr", id: `w1:p${n}` },
  pane: `w1:p${n}`,
  openedAt: new Date(T0 - 3_600_000).toISOString(),
  ...over,
});

/** A home and its registry. What runs on the machine comes from `herdr` below. */
export const restoreWorld = () => {
  const state = withState();
  const world = newWorld();
  /** Lines that `ps` shows beside what runs in the panes. */
  const hands = { table: "" };
  const deps = (): RestoreDeps => ({
    ...depsFor(world, fakeClock(T0), state.dir, {
      runtime: "herdr",
      laneWorkspace: "w1",
      agentCommand: ["omo", "--model", "{model}", "{prompt}"],
      startupWaitSeconds: 4,
      leadPane: "",
    }),
    clock: { now: () => T0, sleep: async () => {} },
    launchEnv: () => ({}),
  });

  const register = async (...lanes: Lane[]) => {
    for (const l of lanes) await deps().registry.write(l);
  };
  const sessionFile = (n: number, text: string, timestamp = "2026-01-01T11:30:01.000Z") => {
    const dir = sessionDirFor(join(state.dir, "sessions"), "/repo");
    mkdirSync(dir, { recursive: true });
    const line = JSON.stringify({ type: "message", timestamp, message: { role: "user", content: text } });
    writeFileSync(join(dir, `2026-01-01T11-30-00-000Z_${sid(n)}.jsonl`), `${line}\n`);
  };
  /** What omo has on record as started by a session: a persistent monitor, one that is not, a background command. */
  const started = (n: number, pids: { always?: number; once?: number; job?: number } | "torn") => {
    const dir = join(sessionDirFor(join(state.dir, "sessions"), "/repo"), "extensions", "terminal");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `${sid(n)}.json`);
    if (pids === "torn") return writeFileSync(path, "{");
    const entry = (pid?: number, more = {}) => (pid === undefined ? [] : [{ ...more, runtime: { pid } }]);
    const monitors = [...entry(pids.always, { persistent: true }), ...entry(pids.once, { persistent: false })];
    writeFileSync(path, JSON.stringify({ monitors, backgroundSessions: entry(pids.job) }));
  };
  return { state, world, hands, deps, register, sessionFile, started };
};
export type RestoreWorld = ReturnType<typeof restoreWorld>;

type HerdrPane = {
  id: string;
  cmd?: string;
  status?: string;
  /** Named as an agent by herdr, with no process. */ remembered?: boolean;
  /** A program that is no agent runs in front. */ program?: string;
  /** The agent is stopped, with the shell in front of it. */ stopped?: boolean;
  screen?: string;
};
/** herdr after its server restarted: the same pane ids, and in them what herdr itself put there. `ids`: those of new panes. */
export const herdr = (w: RestoreWorld, panes: HerdrPane[], how: { slow?: boolean; ids?: string[] } = {}) => {
  let next = 1;
  const pid = (id: string) => 1_000 + Number(id.split("p")[1]);
  const base = w.deps();
  const run: Runner = async (argv) => {
    w.world.calls.push([...argv]);
    const ok = (result: unknown) => ({ code: 0, out: JSON.stringify({ result }), err: "" });
    if (argv[0] === "kill") return ok({});
    // The environment of a pane's root process.
    if (argv[0] === "ps" && argv[1] === "eww") {
      const root = panes.find((p) => String(pid(p.id)) === argv.at(-1));
      return { code: 0, out: `-zsh HERDR_PANE_ID=${root?.id ?? ""}`, err: "" };
    }
    if (argv[0] === "ps")
      return {
        code: 0,
        out: panes
          .map((p) => {
            const line = p.cmd ?? p.program;
            return `${pid(p.id)} 1 -zsh\n${line ? `${pid(p.id) + 500} ${pid(p.id)} ${line}` : ""}`;
          })
          .concat("1 0 /sbin/init", w.hands.table)
          .join("\n"),
        err: "",
      };
    const [, noun, verb, id] = argv;
    const pane = panes.find((p) => p.id === (verb === "process-info" ? argv[4] : id));
    const shown = (p: HerdrPane) => ({
      pane_id: p.id,
      workspace_id: "w1",
      ...((p.cmd && !how.slow) || p.remembered
        ? { agent: "pi", agent_status: p.status ?? "idle" }
        : { agent_status: "unknown" }),
    });
    if (noun === "tab" && verb === "create") {
      const made: HerdrPane = { id: how.ids?.shift() ?? `w1:p5${next++}` };
      panes.push(made);
      return ok({ root_pane: { pane_id: made.id, workspace_id: "w1" }, tab: { tab_id: "w1:t9" } });
    }
    if (noun === "pane" && verb === "list") return ok({ panes: panes.map(shown) });
    if (!pane) return { code: 1, out: "", err: "pane_not_found" };
    if (verb === "get") return ok({ pane: shown(pane) });
    if (verb === "read") return { code: 0, out: pane.screen ?? "", err: "" };
    if (verb === "close") panes.splice(panes.indexOf(pane), 1);
    if (verb === "run") pane.cmd = argv[4] ?? "";
    if (verb === "prompt") pane.status = "working";
    const front =
      pane.cmd && !pane.stopped
        ? { name: how.slow ? "env" : "omo", argv: [how.slow ? "env" : "omo"], pid: pid(pane.id) + 500 }
        : pane.program
          ? { name: pane.program, argv: [pane.program], pid: pid(pane.id) + 500 }
          : { name: "zsh", argv: ["-zsh"], pid: pid(pane.id) };
    if (verb === "process-info")
      return ok({
        process_info: {
          pane_id: pane.id,
          shell_pid: pid(pane.id),
          foreground_process_group_id: front.pid,
          foreground_processes: [front],
        },
      });
    return ok({});
  };
  return { ...base, run };
};
export const sessionPath = (n: number) => `/s/--repo--/2026-01-01T11-30-00-000Z_${sid(n)}.jsonl`;
export const done = (w: RestoreWorld, verb: string) =>
  w.world.calls.filter((c) => c[0] === "herdr" && c[2] === verb).map((c) => c.slice(3).join(" "));
/** The agents that were started, by the line typed into their pane. */
export const starts = (w: RestoreWorld) => done(w, "run").map((call) => call.replace(/^\S+ /, ""));

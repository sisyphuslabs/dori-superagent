import { existsSync } from "node:fs";

import { type DoriConfig, fill } from "./config.ts";
import { AGENT_SESSION_KINDS, type SessionRef } from "../../../../src/runtime/types.ts";
import { type Lane, type Registry, sessionOf, statusOf, withStatus } from "./registry.ts";
import { type ChosenRuntimes, type Clock, iso, type Runner, runtimesOf } from "./run.ts";
import { sendVerified } from "./sessions.ts";
import { checkDone, type SignalIo } from "./signals.ts";
import { laneProcesses, stopLeftovers } from "./lane-processes.ts";
import { Supervision } from "./supervision.ts";
import { Lessons, type LessonInput } from "./lessons.ts";
import { discoverWorktrees, unpushedWork } from "./worktree-check.ts";

export type FlowDeps = {
  readonly run: Runner;
  readonly clock: Clock;
  readonly registry: Registry;
  readonly config: DoriConfig;
  readonly exists?: (path: string) => boolean;
  readonly signalIo?: SignalIo;
  /** The session runtimes; built from `run`, `clock` and `config.runtime` when absent. */
  readonly rts?: ChosenRuntimes;
  /** The environment the runtimes are chosen from and run with; process.env when absent. */
  readonly env?: Readonly<Record<string, string | undefined>>;
};

const signalIo = (deps: FlowDeps, lane: Lane): SignalIo => ({
  cwd: lane.cwd ?? deps.config.defaultCwd,
  ...deps.signalIo,
});

const windowMs = (deps: FlowDeps): number => deps.config.closeAfterMin * 60_000;

/** A verified lane is being torn down and a closed one is gone: neither takes a new claim or objection. */
const settled = (lane: Lane): "closing" | "closed" | null =>
  statusOf(lane) === "verified-done" ? "closing" : statusOf(lane) === "closed" ? "closed" : null;

const claimedAt = (lane: Lane, evidence: string, at: string): Lane =>
  withStatus(lane, "done-claimed", evidence, at, { claim: { at, evidence, emitted: false } });

export const claimDone = async (deps: FlowDeps, lane: Lane, evidence: string): Promise<string> => {
  // Stamped when the claim is written, not when the command started: the window runs from the entry on record.
  const claimed = await deps.registry.change(lane, (l) => claimedAt(l, evidence, iso(deps.clock)), settled);
  // A closing lane's earlier claim is being settled already: a second one must not open it to objections again.
  if (typeof claimed === "string") return `NOT_CLAIMED ${lane.key}: already ${claimed}, claim not recorded`;
  const ref = sessionOf(claimed);
  if (ref) {
    const closesAt = new Date(deps.clock.now() + windowMs(deps)).toISOString().slice(11, 16);
    await sendVerified(
      runtimesOf(deps),
      deps.clock,
      ref,
      `[LEAD] done claim recorded for ${lane.key}: this lane closes automatically at ${closesAt}Z (${deps.config.closeAfterMin} minutes) unless the lead objects with reasons. Stay idle until then; an objection arrives here as [LEAD] not done.`,
    );
  }
  return `LANE_DONE_CLAIMED ${lane.key} ${claimed.pane ?? "-"} ${evidence}`;
};

const notDone = async (deps: FlowDeps, lane: Lane, reasons: readonly string[]): Promise<string> => {
  const ref = sessionOf(lane);
  if (ref)
    await sendVerified(
      runtimesOf(deps),
      deps.clock,
      ref,
      `[LEAD] not done: ${reasons.join("; ")}; keep working, claim again when fixed`,
    );
  return `LANE_NOT_DONE ${lane.key} ${reasons.join("; ")}`;
};

const objected = (lane: Lane, reasons: readonly string[], at: string): Lane =>
  withStatus(lane, "not-done", reasons.join("; "), at, { objection: { at, reasons } });

/** The watcher's own objection. Null when the lane changed status since `lane` was read: that newer word stands. */
const objectFrom = async (deps: FlowDeps, lane: Lane, reasons: readonly string[]): Promise<string | null> =>
  (await deps.registry.write(objected(lane, reasons, iso(deps.clock)))) ? notDone(deps, lane, reasons) : null;

export const objectDone = async (deps: FlowDeps, lane: Lane, reasons: readonly string[]): Promise<string> => {
  const written = await deps.registry.change(lane, (l) => objected(l, reasons, iso(deps.clock)), settled);
  // Once the watcher has verified a lane its session and worktrees are going: an objection cannot keep it open.
  if (typeof written === "string")
    return `REFUSED ${lane.key}: already ${written}, objection not recorded; open a new lane for what is left`;
  return notDone(deps, written, reasons);
};

export const closeLane = async (
  deps: FlowDeps,
  lane: Lane,
  note: string,
  lesson?: Pick<LessonInput, "rule" | "evidence">,
): Promise<{ readonly closed: boolean; readonly lines: string[] }> => {
  const exists = deps.exists ?? existsSync;
  const checks = await checkDone(lane.done, deps.run, signalIo(deps, lane));
  const lines = checks.map((c) => `SIGNAL ${c.ok ? "OK " : "NOT"} ${c.signal} -> ${c.detail}`);
  if (checks.some((c) => !c.ok)) {
    const refused = [...lines, `REFUSED ${lane.key}: a Done signal is not live`];
    // A verified lane takes no objection from anyone else, so whoever finds its signal dead reopens it here. Without
    // that, a lane whose close was cut short could be neither closed nor objected to once a signal stopped reading back.
    const dead = lines.filter((l) => l.startsWith("SIGNAL NOT"));
    const reopened = statusOf(lane) === "verified-done" ? await objectFrom(deps, lane, dead) : null;
    return { closed: false, lines: reopened ? [...refused, reopened] : refused };
  }
  // Cost is recorded on a best-effort basis: a failing hook is printed and never keeps a verified lane open.
  try {
    const cost = await new Supervision({ ...deps, stateDir: deps.config.stateDir }, deps.config.supervision).close(
      lane,
    );
    if (cost) lines.push(`COST ${lane.key} tokens=${cost.tokens ?? "unknown"} costUsd=${cost.costUsd ?? "unknown"}`);
  } catch (error) {
    lines.push(`COST ${lane.key} not recorded: ${error instanceof Error ? error.message : String(error)}`);
  }
  const cleanup: string[] = [];
  const hook = deps.config.hooks.threadDone;
  if (hook && lane.thread !== "none") {
    const r = await deps.run(fill(hook, { thread: lane.thread, text: note, key: lane.key }));
    cleanup.push(r.code === 0 ? "thread marked done" : `thread hook failed: ${r.err.slice(0, 160)}`);
  }
  const ref = sessionOf(lane);
  if (ref) {
    const procs = await laneProcesses(runtimesOf(deps), deps.run, ref);
    const closed = await closeSession(deps, ref);
    cleanup.push(closed);
    if (!closed.endsWith("not closed")) cleanup.push(await stopLeftovers(deps.run, procs));
  }
  const root = lane.cwd ?? deps.config.defaultCwd;
  for (const wt of (await discoverWorktrees(lane, deps.run, [deps.config.defaultCwd])).filter(exists)) {
    const r = await deps.run(["git", "-C", root, "worktree", "remove", wt]);
    cleanup.push(r.code === 0 ? `worktree ${wt} removed` : `worktree ${wt} kept: ${r.err.slice(0, 120)}`);
  }
  const at = iso(deps.clock);
  const receipt = { checks, note, cleanup };
  // On top of the record as it is now: the teardown awaited hooks and sessions, and other writers do not wait for it.
  const closed = (current: Lane): Lane => withStatus(current, "closed", note, at, { closedAt: at, receipt });
  await deps.registry.change(lane, closed, () => null);
  // A host session is resumed by any read that names it, so one read between its close and this write (a launch's
  // startup check) brings it back: close it once more now that every reader sees the lane closed.
  if (ref && AGENT_SESSION_KINDS.has(ref.runtime)) await closeSession(deps, ref);
  if (lesson) {
    try {
      const added = new Lessons(deps.config.stateDir).add({ ...lesson, lane: lane.key, cwd: root }, deps.clock.now());
      lines.push(`LESSON ${added.id}`);
    } catch (error) {
      // Lesson capture is optional; report failure without undoing a completed close.
      lines.push(`LESSON_WARNING ${lane.key}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { closed: true, lines: [...lines, `CLOSED ${lane.key} ${JSON.stringify(receipt)}`] };
};

/** Closes the lane's tab when it has one, else its session; a failed close is named in the receipt, never thrown. */
const closeSession = async (deps: FlowDeps, ref: SessionRef): Promise<string> => {
  const what = ref.container ? `tab ${ref.container}` : `pane ${ref.id}`;
  try {
    await runtimesOf(deps)
      .for(ref)
      .close(ref, ref.container ? "container" : "session");
    return `${what} closed`;
  } catch {
    return `${what} not closed`;
  }
};

/** Null when the lane changed status while it was checked: the watcher writes nothing, and that newer word stands. */
const settle = async (deps: FlowDeps, lane: Lane, evidence: string): Promise<string | null> => {
  const blocked = await unpushedWork(deps, lane);
  if (blocked.length) return objectFrom(deps, lane, blocked);
  const failing = (await checkDone(lane.done, deps.run, signalIo(deps, lane)))
    .filter((c) => !c.ok)
    .map((c) => `${c.signal} -> ${c.detail}`);
  if (failing.length) return objectFrom(deps, lane, failing);
  const verified = withStatus(lane, "verified-done", "Done signals read back live", iso(deps.clock));
  if (!(await deps.registry.write(verified))) return null;
  const result = await closeLane(deps, verified, `Done: ${evidence}`);
  // A signal stopped reading back since the verification: the close has reopened the lane, unless it changed meanwhile.
  if (!result.closed) return result.lines.find((l) => l.startsWith("LANE_NOT_DONE")) ?? null;
  return `LANE_CLOSED ${lane.key} ${result.lines.at(-1)?.split(" ").slice(2).join(" ") ?? ""}`;
};

/** One lane's turn in a tick. Lines go straight into `out`, so what was said before an error is not lost with it. */
const watchLane = async (deps: FlowDeps, listed: Lane, stuck: Set<string>, out: string[]): Promise<void> => {
  if (statusOf(listed) === "verified-done") {
    // Its close was cut short (an error mid-teardown, a restart). Finishing it here would need to know that nobody is
    // still tearing the lane down, so it is only named: once per verification, a close window after it.
    const verifiedAt = listed.history?.at(-1)?.at ?? "";
    const mark = `${listed.key} ${verifiedAt}`;
    if (stuck.has(mark) || deps.clock.now() - Date.parse(verifiedAt) < windowMs(deps)) return;
    // The list may be minutes old by now: named only if that verification is still the last word on record.
    const now = await deps.registry.read(listed.key);
    if (!now || statusOf(now) !== "verified-done" || !Bun.deepEquals(now.history, listed.history)) return;
    stuck.add(mark);
    const how = `if no close of it is still running, close it by hand: dori close ${listed.key}`;
    out.push(`LANE_CLOSE_STUCK ${listed.key} verified but not closed; ${how}`);
    return;
  }
  const claim = listed.claim;
  if (statusOf(listed) !== "done-claimed" || !claim) return;
  let lane = listed;
  if (!claim.emitted) {
    lane = { ...lane, claim: { ...claim, emitted: true } };
    // Refused when the lane changed status since it was listed: this claim is no longer the one to announce or settle.
    if (!(await deps.registry.write(lane))) return;
    out.push(`LANE_DONE_CLAIMED ${lane.key} ${lane.pane ?? "-"} ${claim.evidence}`);
  }
  if (deps.clock.now() - Date.parse(claim.at) < windowMs(deps)) return;
  const line = await settle(deps, lane, claim.evidence);
  if (line !== null) out.push(line);
};

/** `stuck` holds the cut-short closes already named, so a watcher names each of them once for as long as it runs. */
export const watchTick = async (deps: FlowDeps, stuck: Set<string> = new Set()): Promise<string[]> => {
  const out: string[] = [];
  for (const listed of await deps.registry.list()) {
    try {
      await watchLane(deps, listed, stuck, out);
    } catch (error) {
      // One lane's failure costs neither the lines above nor the lanes after it.
      out.push(`LANE_WATCH_WARN ${listed.key} ${String(error).slice(0, 200)}`);
    }
  }
  return out;
};

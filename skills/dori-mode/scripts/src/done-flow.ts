import { existsSync } from "node:fs";

import { type DoriConfig, fill } from "./config.ts";
import { AGENT_SESSION_KINDS, type SessionRef } from "../../../../src/runtime/types.ts";
import { type Claim, type Lane, type LaneStatus, type Registry, sessionOf, statusOf, withStatus } from "./registry.ts";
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

export const claimDone = async (deps: FlowDeps, lane: Lane, evidence: string): Promise<string> => {
  // A paused lane can still be woken, and its owner said wait: a claim from it would close it while paused.
  if (statusOf(lane) === "paused") return `NOT_CLAIMED ${lane.key} is paused; claim done after the owner resumes it`;
  const at = iso(deps.clock);
  await deps.registry.write(
    withStatus(lane, "done-claimed", evidence, at, { claim: { at, evidence, emitted: false } }),
  );
  const ref = sessionOf(lane);
  if (ref) {
    const closesAt = new Date(deps.clock.now() + windowMs(deps)).toISOString().slice(11, 16);
    await sendVerified(
      runtimesOf(deps),
      deps.clock,
      ref,
      `[LEAD] done claim recorded for ${lane.key}: this lane closes automatically at ${closesAt}Z (${deps.config.closeAfterMin} minutes) unless the lead objects with reasons. Stay idle until then; an objection arrives here as [LEAD] not done.`,
    );
  }
  return `LANE_DONE_CLAIMED ${lane.key} ${lane.pane ?? "-"} ${evidence}`;
};

export const objectDone = async (deps: FlowDeps, lane: Lane, reasons: readonly string[]): Promise<string> => {
  const at = iso(deps.clock);
  await deps.registry.write(withStatus(lane, "not-done", reasons.join("; "), at, { objection: { at, reasons } }));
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

export const closeLane = async (
  deps: FlowDeps,
  lane: Lane,
  note: string,
  lesson?: Pick<LessonInput, "rule" | "evidence">,
  /** Runs after the signals read back and before anything is torn down; any reason it returns refuses the close. */
  recheck?: () => Promise<readonly string[]>,
): Promise<{ readonly closed: boolean; readonly lines: string[] }> => {
  const exists = deps.exists ?? existsSync;
  const checks = await checkDone(lane.done, deps.run, signalIo(deps, lane));
  const lines = checks.map((c) => `SIGNAL ${c.ok ? "OK " : "NOT"} ${c.signal} -> ${c.detail}`);
  if (checks.some((c) => !c.ok))
    return { closed: false, lines: [...lines, `REFUSED ${lane.key}: a Done signal is not live`] };
  const held = (await recheck?.()) ?? [];
  if (held.length) return { closed: false, lines: [...lines, ...held.map((r) => `REFUSED ${lane.key}: ${r}`)] };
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
  // From the record as it is now: the teardown awaited hooks and sessions, and other writers do not wait for it.
  const latest = (await deps.registry.read(lane.key)) ?? lane;
  await deps.registry.write(withStatus(latest, "closed", note, at, { closedAt: at, receipt }));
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

/**
 * The lane as stored now, if it still holds this claim in `status`. The watcher awaits git and the Done signals between
 * its read and its write; writing its older copy would undo an objection, a pause or a close that landed meanwhile.
 */
const stillClaimed = async (
  deps: FlowDeps,
  key: string,
  claim: Claim,
  status: LaneStatus = "done-claimed",
): Promise<Lane | null> => {
  const now = await deps.registry.read(key);
  return now && statusOf(now) === status && now.claim?.at === claim.at ? now : null;
};

const settle = async (deps: FlowDeps, lane: Lane, claim: Claim): Promise<string> => {
  const changed = `LANE_SETTLE_SKIPPED ${lane.key}: its claim changed while it was checked`;
  const blocked = await unpushedWork(deps, lane);
  const failing = blocked.length
    ? []
    : (await checkDone(lane.done, deps.run, signalIo(deps, lane)))
        .filter((c) => !c.ok)
        .map((c) => `${c.signal} -> ${c.detail}`);
  const fresh = await stillClaimed(deps, lane.key, claim);
  if (!fresh) return changed;
  if (blocked.length || failing.length) return objectDone(deps, fresh, blocked.length ? blocked : failing);
  const verified = withStatus(fresh, "verified-done", "Done signals read back live", iso(deps.clock));
  await deps.registry.write(verified);
  // Work can land while the signals read back again: check it last, then the record, right before the teardown.
  let held: readonly string[] = [];
  let lost = false;
  const result = await closeLane(deps, verified, `Done: ${claim.evidence}`, undefined, async () => {
    held = await unpushedWork(deps, verified);
    lost = !(await stillClaimed(deps, lane.key, claim, "verified-done"));
    return lost ? ["its claim changed while it was checked"] : held;
  });
  if (result.closed) return `LANE_CLOSED ${lane.key} ${result.lines.at(-1)?.split(" ").slice(2).join(" ") ?? ""}`;
  const now = lost ? null : await stillClaimed(deps, lane.key, claim, "verified-done");
  if (!now) return changed;
  return objectDone(deps, now, held.length ? held : result.lines.filter((l) => l.startsWith("SIGNAL NOT")));
};

export const watchTick = async (deps: FlowDeps): Promise<string[]> => {
  const out: string[] = [];
  for (const listed of await deps.registry.list()) {
    if (statusOf(listed) !== "done-claimed" || !listed.claim) continue;
    let lane = listed;
    const claim = listed.claim;
    if (!claim.emitted) {
      const fresh = await stillClaimed(deps, listed.key, claim);
      if (!fresh) continue;
      out.push(`LANE_DONE_CLAIMED ${lane.key} ${lane.pane ?? "-"} ${claim.evidence}`);
      lane = { ...fresh, claim: { ...claim, emitted: true } };
      await deps.registry.write(lane);
    }
    if (deps.clock.now() - Date.parse(claim.at) < windowMs(deps)) continue;
    out.push(await settle(deps, lane, claim));
  }
  return out;
};

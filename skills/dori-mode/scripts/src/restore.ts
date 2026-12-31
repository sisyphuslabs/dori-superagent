/**
 * dori restore: after the machine or herdr went down, open every open herdr lane again with its own command, in its
 * own session. What is alive, or not surely the lane's, is left as it is and named. It sends no text to any session.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { formatRef, type SessionRef } from "../../../../src/runtime/types.ts";
import type { FlowDeps } from "./done-flow.ts";
import { LockHeldError, underLock } from "./heavy-lock.ts";
import { sessionFields, sessionOf, statusOf } from "./registry.ts";
import { openLane, openTwice, reasonOf } from "./restore-open.ts";
import { type Found, planRestore, type RestoreOptions } from "./restore-plan.ts";
import { runtimesOf } from "./run.ts";
import { statusLookup } from "./sessions.ts";

/** Lanes opened together: twenty agents starting at once kept every one of them from answering for minutes. */
const BATCH = 3;
const POLL_MS = 2_000;
const CALL_MS = 20_000;
const RUNTIME_WAIT_MS = 60_000;
const SETTLE_MS = 20_000;
/** An agent gets at least as long to show as `dori launch` gives it. */
const FIRST_CHECK_SECONDS = 20;

export type RestoreDeps = FlowDeps & { readonly launchEnv?: () => Record<string, string> };
type Restored = { readonly exitCode: number; readonly lines: string[] };

/** One run at a time in a home: two would each open the lanes they both saw down. */
export const restoreLanes = async (deps: RestoreDeps, options: RestoreOptions = {}): Promise<Restored> => {
  // Right after a boot a call can hang; without an end to it the lock would be held, and every later run refused.
  const limited: RestoreDeps = { ...deps, run: (argv, opts) => deps.run(argv, { timeoutMs: CALL_MS, ...opts }) };
  if (options.dryRun) return restoreHeld(limited, options);
  const dir = join(deps.config.stateDir, "restore");
  mkdirSync(dir, { recursive: true });
  try {
    return await underLock(dir, () => restoreHeld(limited, options), undefined, false);
  } catch (e) {
    if (!(e instanceof LockHeldError)) throw e;
    return { exitCode: 1, lines: ["RUNNING another dori restore is at work in this home"] };
  }
};

const restoreHeld = async (deps: RestoreDeps, options: RestoreOptions): Promise<Restored> => {
  const rts = runtimesOf(deps);
  const { clock } = deps;
  if (rts.failure) return { exitCode: 1, lines: [`RESTORE no terminal runtime: ${rts.failure.message}`] };
  const unclosed = (await deps.registry.scan()).lanes.filter((lane) => statusOf(lane) !== "closed");
  const pane = unclosed.map(sessionOf).find((ref) => ref?.runtime === "herdr");
  // After a boot this can run before herdr does; nothing below means anything until it answers.
  const end = clock.now() + RUNTIME_WAIT_MS;
  for (let waited = POLL_MS; pane; waited += POLL_MS) {
    try {
      await rts.for(pane).list();
      break;
    } catch (e) {
      if (waited >= RUNTIME_WAIT_MS || clock.now() >= end)
        return { exitCode: 1, lines: [`RESTORE herdr does not answer: ${reasonOf(e)}`] };
      await clock.sleep(POLL_MS);
    }
  }
  let plan = await planRestore(deps, options);
  const settled = clock.now() + SETTLE_MS;
  for (
    let waited = 0;
    !options.dryRun && plan.unsettled && waited < SETTLE_MS && clock.now() < settled;
    waited += POLL_MS
  ) {
    await clock.sleep(POLL_MS);
    plan = await planRestore(deps, options);
  }
  const { lines } = plan;
  const opened: string[] = [];
  const open = async (found: Found): Promise<void> => {
    const { key } = found.lane;
    try {
      const runtime = rts.for(found.ref);
      const ref = await openLane(deps, runtime, found);
      const problem = (await notUp(deps, ref)) ?? (await openTwice(deps, found, ref));
      // Closed while its agent was starting: a close that had read the old record never saw this terminal.
      const now = await deps.registry.read(key);
      if (now && statusOf(now) === "closed") {
        await runtime.close(ref, "container");
        lines.push(`LEFT ${key}: was closed meanwhile`);
      } else if (problem) lines.push(`LEFT ${key}: ${problem}`);
      else {
        // A sweep that had read the old record can have written it back.
        if (now?.sessionRef && formatRef(now.sessionRef) !== formatRef(ref))
          await deps.registry.write({ ...now, ...sessionFields(ref), session: found.session });
        const paused = now && statusOf(now) === "paused";
        if (!paused) opened.push(key);
        lines.push(`OPENED ${key} ${formatRef(ref)}${paused ? ", still paused: dori resume ends that" : ""}`);
      }
    } catch (e) {
      lines.push(`LEFT ${key}: ${reasonOf(e)}`.slice(0, 300));
    }
  };
  for (let i = 0; i < plan.toOpen.length; i += BATCH) await Promise.all(plan.toOpen.slice(i, i + BATCH).map(open));
  if (opened.length > 0)
    lines.push(
      `SAY_GO_ON ${opened.toSorted().join(" ")} (no text was sent; one that does not go on by itself needs a word)`,
    );
  return { exitCode: lines.some((line) => line.startsWith("LEFT ")) ? 1 : 0, lines };
};

/** Why a started agent does not count as up; undefined once it is. One that waits at a prompt keeps its terminal. */
const notUp = async (deps: RestoreDeps, ref: SessionRef): Promise<string | undefined> => {
  const runtime = runtimesOf(deps).for(ref);
  const seconds = Math.max(FIRST_CHECK_SECONDS, deps.config.startupWaitSeconds);
  const end = deps.clock.now() + seconds * 1_000;
  for (let waited = 0; waited < seconds * 1_000 && deps.clock.now() < end; waited += POLL_MS) {
    const { status } = await statusLookup(runtimesOf(deps), ref);
    if (status === "blocked" || status === "error")
      return `is open in ${formatRef(ref)} and ${status}; look at its screen`;
    if (status === "idle" || status === "working" || status === "done") return undefined;
    await deps.clock.sleep(POLL_MS);
  }
  const seen = await runtime.probe(ref);
  const atShell = seen.shellInFront && seen.foreground !== undefined;
  // Closed, or a periodic run would leave one more shell each time.
  if (atShell) await runtime.close(ref, "container");
  return `its agent did not show in ${seconds} s; ${formatRef(ref)} is ${atShell ? "closed, back at the shell" : "left open"}`;
};

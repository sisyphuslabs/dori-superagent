import { resolve } from "node:path";

import { formatRef, type SessionRef, type SessionRuntime } from "../../../../src/runtime/types.ts";
import { configPath, fill } from "./config.ts";
import type { FlowDeps } from "./done-flow.ts";
import { stopLeftovers } from "./lane-processes.ts";
import { quoteForPane } from "./launch-footer.ts";
import { type Lane, sessionFields, statusOf } from "./registry.ts";
import { jobUnder } from "./restore-jobs.ts";
import { busy, type Found, isBare, processes, runningAs } from "./restore-plan.ts";
import { firstWord, waitsFor } from "./restore-word.ts";
import { iso, runtimesOf } from "./run.ts";
import { ALL_PS_ARGV, descendants, type Proc, resolveSession } from "./session-id.ts";
import { laneLaunchEnv } from "./slack-token.ts";

const POLL_MS = 2_000;
const TRIES = 15;

export const reasonOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** The lane as it is now: a batch can come minutes after the plan, and a close or a pause in between holds. */
const current = async ({ registry }: FlowDeps, { lane, ref }: Found): Promise<Lane> => {
  const now = await registry.read(lane.key);
  if (!now || statusOf(now) === "closed") throw new Error("was closed meanwhile");
  if (statusOf(now) !== statusOf(lane)) throw new Error(`is ${statusOf(now)} by now`);
  if (!now.sessionRef || formatRef(now.sessionRef) !== formatRef(ref))
    throw new Error("moved to another terminal meanwhile");
  return now;
};

/**
 * An omo that herdr brought back starts its monitors again and is told of them, so one that was idle a moment ago is
 * often in a turn of a few seconds. Half a minute is given for it to end; a longer turn is work, and is not cut off.
 */
const turnOver = async (deps: FlowDeps, ref: SessionRef): Promise<void> => {
  for (let i = 0; ; i++) {
    const doing = busy(await runtimesOf(deps).for(ref).probe(ref));
    if (doing === undefined) return;
    if (i >= TRIES) throw new Error(`the omo herdr reopened in ${formatRef(ref)} is ${doing}`);
    await deps.clock.sleep(POLL_MS);
  }
};

/**
 * Closes the lane's old pane when the bare omo in it holds the lane's session: two agents would write one conversation.
 * Gives back that omo and what it started.
 * Nothing else is closed. A pane id proves nothing by itself: herdr counts from the start again once its session file is
 * lost, so the old id can be a person's shell by now, or a pane this very run made.
 */
const clearOld = async (deps: FlowDeps, found: Found): Promise<Proc[]> => {
  const { lane, session, ref } = found;
  const { run, config, registry } = deps;
  const rts = runtimesOf(deps);
  if ((await rts.for(ref).probe(ref)).status === "gone") return [];
  const table = await processes(run);
  const cwd = lane.cwd ?? config.defaultCwd;
  const hit = await resolveSession(ref, cwd, table, { run, rts, sessionsDir: config.sessionsDir });
  if (hit.id !== session) return [];
  const place = formatRef(ref);
  if (!isBare(ref, table, hit.pid)) throw new Error(`its session runs in ${place} by now`);
  const claimed = (await registry.scan()).lanes.some(
    (l) => l.key !== lane.key && statusOf(l) !== "closed" && l.sessionRef && formatRef(l.sessionRef) === place,
  );
  if (ref.id === config.leadPane || claimed)
    throw new Error(`its session runs in ${place}, which is also the lead's or another lane's`);
  await turnOver(deps, ref);
  await current(deps, found); // a close or a pause that came during the wait holds
  const now = await processes(run);
  const still = await resolveSession(ref, cwd, now, { run, rts, sessionsDir: config.sessionsDir });
  if (still.pid === undefined || still.pid !== hit.pid || still.id !== session || !isBare(ref, now, still.pid))
    throw new Error(`something else runs in ${place} by now`);
  const other = runningAs(now, lane, session, still.pid);
  if (other) throw new Error(`its session is open as pid ${other.pid} too, not only in ${place}`);
  // It can have started a turn, a child task or a command since the wait.
  const doing = busy(await rts.for(ref).probe(ref));
  if (doing) throw new Error(`the omo herdr reopened in ${place} is ${doing}`);
  const last = await processes(run, ALL_PS_ARGV);
  const job = jobUnder(last, still.pid, { ...config, cwd, session });
  if (job) throw new Error(`the omo herdr reopened in ${place} is running a command, pid ${job}`);
  const ran = [...last.filter((p) => p.pid === still.pid), ...descendants(last, still.pid)];
  await rts.for(ref).close(ref);
  return ran;
};

/** Waits until no process holds the session: an omo whose pane was just closed takes a moment to end. */
const untilFree = async ({ run, clock }: FlowDeps, { lane, session }: Found): Promise<void> => {
  for (let i = 0; ; i++) {
    const other = runningAs(await processes(run), lane, session);
    if (!other) return;
    if (i >= TRIES) throw new Error(`its session is open as pid ${other.pid}`);
    await clock.sleep(POLL_MS);
  }
};

/** Opens the lane's session in a new terminal with the lane's own command, and writes that down before the agent starts. */
export const openLane = async (
  deps: FlowDeps & { readonly launchEnv?: () => Record<string, string> },
  runtime: SessionRuntime,
  found: Found,
): Promise<{ readonly ref: SessionRef; readonly silent?: string | undefined }> => {
  const { config, clock, registry } = deps;
  const { model = config.defaultModel, key, cwd = config.defaultCwd } = await current(deps, found);
  const env = {
    ...(deps.launchEnv ?? (() => laneLaunchEnv(process.env, configPath())))(),
    DORI_STATE_DIR: resolve(config.stateDir),
  };
  const spec = { name: key, role: "lane", container: "tab", cwd, env, model } as const;
  const ref = await runtime.create(config.laneWorkspace ? { ...spec, group: config.laneWorkspace } : spec);
  try {
    const ran = await clearOld(deps, found);
    await untilFree(deps, found).catch((e: unknown) => {
      const pids = ran.slice(1).map((p) => p.pid);
      throw new Error(`${reasonOf(e)}${pids.length ? `; what it started was not stopped: ${pids.join(" ")}` : ""}`);
    });
    // What the bare omo watched outlives it, and the lane's own omo starts its monitors again. Not before that one has
    // ended: it would take them for finished.
    const stopped = ran.length > 0 ? `; ${await stopLeftovers(deps.run, ran)}` : "";
    const { tab: _tab, ...latest } = await current(deps, found);
    // Read as late as can be: a question or a pause may have come since the plan.
    const silent = waitsFor(config, latest, cwd, found.session);
    const note = `reopened in ${formatRef(ref)}${stopped}${silent ? `; not told to go on: ${silent}` : ""}`;
    await registry.write({
      ...latest,
      ...sessionFields(ref),
      session: found.session,
      history: [...(latest.history ?? []), { at: iso(clock), status: statusOf(latest), note }],
    });
    // With the prompt goes a `--` before it: --session after that would be read as text.
    const command = config.agentCommand.filter(
      (part, i, all) => !part.includes("{prompt}") && !(part === "--" && all[i + 1]?.includes("{prompt}")),
    );
    const word = silent === undefined ? ["--", firstWord(config, latest)] : [];
    const argv = [...fill(command, { model }), "--session", found.session, ...word];
    await runtime.start(ref, argv.map(quoteForPane).join(" "));
    return { ref, silent };
  } catch (e) {
    const kept = await runtime.close(ref, "container").then(
      () => "",
      () => `; the pane made for it, ${formatRef(ref)}, could not be closed`,
    );
    throw new Error(`${reasonOf(e)}${kept}`, { cause: e });
  }
};

/** Says so when another process holds the session too, as when herdr put the old pane's agent back after all. */
export const openTwice = async (
  deps: FlowDeps,
  { lane, session }: Found,
  ref: SessionRef,
): Promise<string | undefined> => {
  const { run, config } = deps;
  const table = await processes(run);
  const own = await resolveSession(ref, lane.cwd ?? config.defaultCwd, table, {
    run,
    rts: runtimesOf(deps),
    sessionsDir: config.sessionsDir,
  });
  const other = own.pid === undefined ? undefined : runningAs(table, lane, session, own.pid);
  return other && `its session is open as pid ${other.pid} too, not only in ${formatRef(ref)}`;
};

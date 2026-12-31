/** What dori restore has to do, read from the registry, the terminals and the process table. It changes nothing. */
import { AGENT_SESSION_KINDS, formatRef, type Probe, type SessionRef } from "../../../../src/runtime/types.ts";
import type { FlowDeps } from "./done-flow.ts";
import { laneSession, sessionElsewhere, sessionNamesLane } from "./goal-record.ts";
import { type Lane, RESERVED_LANE_KEY, sessionOf, statusOf } from "./registry.ts";
import { jobUnder } from "./restore-jobs.ts";
import { type ChosenRuntimes, type Runner, runtimesOf } from "./run.ts";
import { AGENT, ALL_PS_ARGV, descendants, parseProcs, type Proc, PS_ARGV, resolveSession } from "./session-id.ts";
import { statusLookup } from "./sessions.ts";

/** This user's processes, all or none: with a part of them a session that an agent holds would read as free. */
export const processes = async (run: Runner, argv: readonly string[] = PS_ARGV): Promise<Proc[]> => {
  const { code, out, err } = await run(argv);
  const table = parseProcs(out);
  if (code !== 0 || table.length === 0) throw new Error(`the processes cannot be read: ${err || `ps exited ${code}`}`);
  return table;
};

/** An agent with the lane's session or launch prompt. A monitor or a jq that only reads the session's file is not one. */
const names = (cmd: string, lane: Lane, session: string | undefined): boolean =>
  AGENT.test(cmd) &&
  ((session !== undefined && new RegExp(`--session .*${session}`).test(cmd)) ||
    cmd.includes(`You are the ${lane.key} lane; report as`));

/** The process that is this lane's agent, or holds its session, wherever it runs; `except` leaves out one agent and its children. */
export const runningAs = (
  table: readonly Proc[],
  lane: Lane,
  session: string | undefined,
  except?: number,
): Proc | undefined => {
  const own = except === undefined ? [] : [except, ...descendants(table, except).map((p) => p.pid)];
  return table.find((p) => !own.includes(p.pid) && names(p.cmd, lane, session));
};

/**
 * How herdr itself brings an agent back after its server restarts: omo with nothing but the path of its session file.
 * Such a lane runs without its model, permission flags, extensions and environment. dori gives the id, not a path, so an
 * agentCommand without flags does not look like this.
 */
export const isBare = (ref: SessionRef, table: readonly Proc[], pid: number | undefined): boolean =>
  ref.runtime === "herdr" &&
  /(?:^|\/)omo --session .+\.jsonl$/.test(table.find((p) => p.pid === pid)?.cmd.trim() ?? "");

/** Why an omo is not ended now; undefined for one between turns with nothing under way. */
export const busy = ({ status, shellInFront, childTasks }: Probe): string | undefined => {
  // A stopped omo reads idle behind the shell someone works in.
  if (shellInFront) return "behind a shell";
  if (childTasks) return "running child tasks";
  return status === "idle" || status === "done" ? undefined : status;
};

/** `ref`: the lane's old pane. */
export type Found = { readonly lane: Lane; readonly ref: SessionRef; readonly session: string };
/** `unsettled`: something was left for what may be over in a moment, so it is worth another look. */
export type Plan = { readonly toOpen: Found[]; readonly lines: string[]; readonly unsettled: boolean };
/** `dryRun` names what would be done. `paused` opens paused lanes too. */
export type RestoreOptions = { readonly dryRun?: boolean; readonly paused?: boolean };

/** What is in a lane's terminal: `bare` is the omo herdr reopened there, `passing` a doubt that may be over in a moment. */
type Seen =
  | "none"
  | { readonly live: string | undefined; readonly pid: number | undefined }
  | { readonly bare: number | undefined }
  | { readonly doubt: string; readonly passing?: boolean };

/** Before a session was read out of its file's path, sync wrote the path down. */
const recordedId = ({ session }: Lane): string | undefined =>
  (/_([0-9a-f-]{36})\.jsonl$/.exec(session ?? "")?.[1] ?? session) || undefined;

export const planRestore = async (deps: FlowDeps, options: RestoreOptions): Promise<Plan> => {
  const { config, run } = deps;
  const rts: ChosenRuntimes = runtimesOf(deps);
  const lines: string[] = [];
  const toOpen: Found[] = [];
  let unsettled = false;
  const { lanes, unreadable } = await deps.registry.scan();
  for (const path of unreadable) lines.push(`LEFT ${path}: cannot be read`);
  const table = await processes(run);
  const cwdOf = (lane: Lane): string => lane.cwd ?? config.defaultCwd;
  /**
   * The session to reopen. A recorded id can be a guess by start time that belongs to a lane started in the same second,
   * so it counts when a process proved it or its first message names this lane, and never when two lanes hold it.
   */
  const sessionFor = (lane: Lane): string | undefined => {
    const recorded = recordedId(lane);
    const shared = lanes.some((l) => l.key !== lane.key && recordedId(l) === recorded);
    const proved = lane.sessionVia === "argv" || lane.sessionVia === "child-env";
    if (recorded && ((proved && !shared) || sessionNamesLane(config.sessionsDir, cwdOf(lane), recorded, lane.key)))
      return recorded;
    const named = laneSession(config.sessionsDir, cwdOf(lane), lane.key, Date.parse(lane.openedAt));
    return named ?? (shared || lane.sessionVia === "start-time" ? undefined : recorded);
  };

  const lookIn = async (ref: SessionRef, lane: Lane, session: string | undefined): Promise<Seen> => {
    const { status, error } = await statusLookup(rts, ref);
    // No answer is no word that the lane is gone: herdr, once it is up, brings its agents back by itself.
    if (error) return { doubt: error, passing: true };
    const hit = await resolveSession(ref, cwdOf(lane), table, { run, rts, sessionsDir: config.sessionsDir });
    if (isBare(ref, table, hit.pid)) {
      if (hit.id !== session)
        return { doubt: "an omo herdr reopened runs there, in a session that is not surely the lane's" };
      // By the probe, which looks at the screen: herdr calls an omo with live monitors `working` between turns too.
      const job =
        hit.pid === undefined
          ? undefined
          : jobUnder(await processes(run, ALL_PS_ARGV), hit.pid, { ...config, cwd: cwdOf(lane), session: hit.id });
      const doing =
        status === undefined
          ? "not made out"
          : (busy(await rts.for(ref).probe(ref)) ?? (job && `running a command, pid ${job}`));
      return doing === undefined
        ? { bare: hit.pid }
        : { doubt: `runs without its flags and is ${doing}`, passing: true };
    }
    let shown = status !== undefined;
    // Right after its server restarts herdr still names the agents it remembers. The processes say what is there.
    if (shown && hit.pid === undefined) {
      const seen = await rts.for(ref).probe(ref);
      if (seen.foreground === undefined) return { doubt: "what runs in its terminal cannot be read", passing: true };
      if (seen.shellInFront) shown = false;
    }
    const cmd = table.find((p) => p.pid === hit.pid)?.cmd ?? "";
    // The record of a launched lane can hold what sync read from its old pane id, another lane's by then.
    const own = hit.id !== "" && (hit.id === session || (lane.model === undefined && hit.id === recordedId(lane)));
    if (shown)
      return own || names(cmd, lane, session)
        ? { live: status, pid: hit.pid }
        : { doubt: "an agent that is not this lane's runs there", passing: true };
    return own ? { doubt: `runs as pid ${hit.pid}, but its terminal shows no agent`, passing: true } : "none";
  };

  const look = async (lane: Lane): Promise<void> => {
    const left = (why: string): void => void lines.push(`LEFT ${lane.key}: ${why}`.slice(0, 300));
    const status = statusOf(lane);
    const ref = sessionOf(lane);
    // An old record of the lead is no lane.
    if (status === "closed" || lane.key === RESERVED_LANE_KEY) return;
    if (status === "done-claimed" || status === "verified-done")
      return void lines.push(`SKIPPED ${lane.key} is ${status}`);
    if (!ref) return left("it has no terminal on record");
    if (AGENT_SESSION_KINDS.has(ref.runtime))
      return void lines.push(`SKIPPED ${lane.key} lives in ${ref.runtime}, which keeps its sessions`);
    const waits = status === "paused" && !options.paused;
    const skipPaused = (): void => void lines.push(`SKIPPED ${lane.key} is paused; dori restore --paused opens it`);
    // hc counts its terminals from the start again after a restart, so what its old ids name now is not known.
    if (ref.runtime !== "herdr")
      return waits ? skipPaused() : left(`it lives in ${ref.runtime}; restore opens herdr lanes only, so far`);
    const session = sessionFor(lane);
    const found = await lookIn(ref, lane, session);
    // One that waits at a prompt is up, but does not go on by itself.
    if (typeof found === "object" && "live" in found) {
      const too = runningAs(table, lane, session, found.pid);
      if (too) return left(`its session is open as pid ${too.pid} too, not only in ${formatRef(ref)}`);
      const waiting = found.live === "blocked" || found.live === "error" ? ` ${found.live}` : "";
      return void lines.push(`LIVE ${lane.key} ${formatRef(ref)}${waiting}`);
    }
    if (typeof found === "object" && "doubt" in found) {
      unsettled ||= found.passing === true;
      return left(`${formatRef(ref)}: ${found.doubt}`);
    }
    // Whoever paused it may have ended its agent on purpose, or gone on with the session on another machine.
    if (waits) return skipPaused();
    if (lane.model === undefined) return left("it was adopted, so the command to open it with is not known");
    // Also a lane that `dori launch` is just opening: it writes the lane down before omo writes a session.
    if (!session) return left("no session is surely its own");
    const bare = found === "none" ? undefined : found;
    const other = runningAs(table, lane, session, bare?.bare);
    if (other) {
      // Often its old agent on the way out: a runtime that is stopped does not wait for all of them.
      unsettled = true;
      return left(`its session is open as pid ${other.pid}, not in its own terminal`);
    }
    if (sessionElsewhere(config.sessionsDir, cwdOf(lane), session))
      return left(`its session belongs to another folder than ${cwdOf(lane)}; correct its cwd in the registry`);
    // herdr answers before it has its panes back, and shows a shell in one before the agent it starts there.
    if (!bare) unsettled = true;
    if (options.dryRun)
      lines.push(`WOULD_OPEN ${lane.key} session=${session}${bare ? " in place of the omo herdr reopened" : ""}`);
    else toOpen.push({ lane, ref, session });
  };
  for (const lane of lanes.sort((a, b) => a.key.localeCompare(b.key))) {
    try {
      await look(lane);
    } catch (e) {
      // One terminal that did not answer is no reason to leave the other lanes down.
      unsettled = true;
      lines.push(`LEFT ${lane.key}: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300));
    }
  }
  return { toOpen, lines, unsettled };
};

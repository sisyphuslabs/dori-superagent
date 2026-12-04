/**
 * The room's pane, for every messenger: the lane named by `leadPane`, and the session log that lane's own agent
 * process published. Both are messenger-neutral. On 2026-12-04 a lane that opened later in the same cwd took the
 * newest file's place and the room's answer was read there, where it was not (PR #11); every messenger now finds
 * its log the same way, through the pane's own process, so none of them can read another lane's answer.
 */
import type { SessionInfo, SessionRef } from "../../../../../src/runtime/types.ts";
import type { DoriConfig } from "../config.ts";
import { type ChosenRuntimes, run, runtimesOf } from "../run.ts";
import { type ListFailure, sessionLogOfPids } from "./session-log.ts";

const leadRef = (config: Pick<DoriConfig, "leadPane" | "runtime">): SessionRef | undefined => {
  const raw = config.leadPane.trim();
  if (!raw) return undefined;
  const [kind, ...rest] = raw.split(":");
  const id = rest.join(":");
  if (kind === "hc" && id) return { runtime: "hc", id };
  if (kind === "herdr" && id) return { runtime: "herdr", id };
  // A bare name (`discord-chat`) is a lane found by name, in the configured runtime.
  return { runtime: config.runtime ?? "hc", id: raw };
};

<<<<<<< HEAD
/**
 * The live session the configured `leadPane` names — by address, else by name — with what the runtime's listing said
 * about it, so a caller that needs its cwd does not list the panes a second time.
 */
=======
const pick = (live: readonly SessionInfo[], ref: SessionRef): SessionInfo | undefined => {
  const name = ref.id.toLowerCase();
  const byAddress = live.find((s) => s.ref.id === ref.id);
  return byAddress ?? live.find((s) => s.name?.toLowerCase() === name);
};

>>>>>>> 732e9dc (fix(메신저): 판 이름 못 찾았을 때 남기는 한 줄을 시험으로 고정하고, 판 찾기에서 군더더기를 걷어낸다)
export const resolveLeadRef = async (
  config: Pick<DoriConfig, "leadPane" | "runtime">,
  rts: ChosenRuntimes,
): Promise<SessionInfo | undefined> => {
  const ref = leadRef(config);
  if (ref === undefined) return undefined;
<<<<<<< HEAD
  const name = ref.id.toLowerCase();
  const live = await rts.for(ref).list();
  return live.find((s) => s.ref.id === ref.id) ?? live.find((s) => s.name?.toLowerCase() === name);
=======
  const listed = pick(await rts.for(ref).list(), ref);
  return listed?.ref;
>>>>>>> 732e9dc (fix(메신저): 판 이름 못 찾았을 때 남기는 한 줄을 시험으로 고정하고, 판 찾기에서 군더더기를 걷어낸다)
};

/**
 * The pane's own session log, found through the agent process it has in front: on 2026-12-04 a lane that opened later in
 * the same cwd took the newest file's place and the room's answer was read there, where it was not. No pane, no agent
 * pid, or two sessions held by it all answer undefined; not finding the log beats reading someone else's.
 */
export const sessionPathForPane = async (
  config: Pick<DoriConfig, "leadPane" | "sessionsDir" | "defaultCwd" | "runtime">,
  rts: ChosenRuntimes = runtimesOf({ run, clock: { now: () => Date.now(), sleep: (ms) => Bun.sleep(ms) }, config }),
  onListFailure?: ListFailure,
): Promise<string | undefined> => {
<<<<<<< HEAD
  const info = await resolveLeadRef(config, rts);
  if (info === undefined) return undefined;
  const rt = rts.for(info.ref);
  let probe: Awaited<ReturnType<typeof rt.probe>>;
  try {
    probe = await rt.probe(info.ref);
=======
  const ref = leadRef(config);
  if (ref === undefined) return undefined;
  const rt = rts.for(ref);
  const listed = pick(await rt.list(), ref);
  if (listed === undefined) return undefined;
  let probe: Awaited<ReturnType<typeof rt.probe>>;
  try {
    probe = await rt.probe(listed.ref);
>>>>>>> 732e9dc (fix(메신저): 판 이름 못 찾았을 때 남기는 한 줄을 시험으로 고정하고, 판 찾기에서 군더더기를 걷어낸다)
  } catch {
    return undefined;
  }
  const cwd = probe.cwd ?? info.cwd ?? config.defaultCwd;
  const pids = [
    ...(probe.foreground ?? []).flatMap((p) => (p.pid === undefined ? [] : [p.pid])),
    ...(probe.pgid === undefined ? [] : [probe.pgid]),
  ];
  // The probe already knows the pane's cwd; a second list just to read it was one more subprocess per room message.
  return pids.length === 0
    ? undefined
    : sessionLogOfPids(config.sessionsDir, probe.cwd ?? listed.cwd ?? config.defaultCwd, pids, onListFailure);
};

/**
 * The pane's log, retried for a moment. The first probe after a pane starts can report no foreground for up to ~0.5s
 * (#209) and a holder record is written just after; a room message is handed over once and never redelivered, so a miss
 * that is only a moment of that window must not lose it.
 */
export const sessionPathForPaneWhenReady = async (
  config: Parameters<typeof sessionPathForPane>[0],
  rts: Parameters<typeof sessionPathForPane>[1] = undefined,
  attempts = 3,
  waitMs = 400,
): Promise<string | undefined> => {
  for (let i = 0; i < attempts; i++) {
    const path = await sessionPathForPane(config, rts).catch(() => undefined);
    if (path !== undefined) return path;
    if (i < attempts - 1) await Bun.sleep(waitMs);
  }
  return undefined;
};

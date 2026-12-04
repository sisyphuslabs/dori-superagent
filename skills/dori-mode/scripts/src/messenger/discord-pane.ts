import type { SessionRef } from "../../../../../src/runtime/types.ts";
import type { DoriConfig } from "../config.ts";
import { type ChosenRuntimes, run, runtimesOf } from "../run.ts";
import { sessionLogOfPids } from "./session-log.ts";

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

export const resolveLeadRef = async (
  config: Pick<DoriConfig, "leadPane" | "runtime">,
  rts: ChosenRuntimes,
): Promise<SessionRef | undefined> => {
  const ref = leadRef(config);
  if (ref === undefined) return undefined;
  const name = ref.id.toLowerCase();
  const live = await rts.for(ref).list();
  const byAddress = live.find((s) => s.ref.id === ref.id);
  if (byAddress) return byAddress.ref;
  return live.find((s) => s.name?.toLowerCase() === name)?.ref;
};

/**
 * The pane's own session log, found through the agent process it has in front: on 2026-12-04 a lane that opened later in
 * the same cwd took the newest file's place and the room's answer was read there, where it was not. No pane, no agent
 * pid, or two sessions held by it all answer undefined; not finding the log beats reading someone else's.
 */
export const sessionPathForPane = async (
  config: Pick<DoriConfig, "leadPane" | "sessionsDir" | "defaultCwd" | "runtime">,
  rts: ChosenRuntimes = runtimesOf({ run, clock: { now: () => Date.now(), sleep: (ms) => Bun.sleep(ms) }, config }),
): Promise<string | undefined> => {
  const ref = await resolveLeadRef(config, rts);
  if (ref === undefined) return undefined;
  const rt = rts.for(ref);
  const cwd = (await rt.list()).find((s) => s.ref.id === ref.id)?.cwd ?? config.defaultCwd;
  let probe: Awaited<ReturnType<typeof rt.probe>>;
  try {
    probe = await rt.probe(ref);
  } catch {
    return undefined;
  }
  const pids = [
    ...(probe.foreground ?? []).flatMap((p) => (p.pid === undefined ? [] : [p.pid])),
    ...(probe.pgid === undefined ? [] : [probe.pgid]),
  ];
  return pids.length === 0 ? undefined : sessionLogOfPids(config.sessionsDir, cwd, pids);
};

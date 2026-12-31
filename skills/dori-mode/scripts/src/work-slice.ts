import type { DoriConfig } from "./config.ts";
import { HeavyAdmissionError } from "./heavy-lock.ts";
import { scopeIn } from "./lane-scope.ts";
import type { Runner } from "./run.ts";

/**
 * What Dori starts beside the lanes. Without a limit of its own such a command fills the machine, and the kernel ends
 * lanes that did nothing. The lead and the terminal server stay outside.
 */
export const WORK_SLICE = "dori-work.slice";

/** The lanes together get 85%; this and that leave the lead the rest. */
export const LIMIT_WORK = ["systemctl", "--user", "set-property", WORK_SLICE, "MemoryMax=10%", "MemorySwapMax=0"];

/** Only where the lanes have limits too: those in a shared omo host have none. */
export const workIsLimited = (config: Pick<DoriConfig, "laneScope" | "laneRuntime">): boolean =>
  config.laneScope !== undefined && config.laneRuntime !== "omo-host";

/** The argv that runs a command there. Empty for one that a limit holds already: in a lane's slice, or in this one. */
export const workPrefix = async (
  run: Runner,
  cgroup: string,
  warn: (line: string) => void,
): Promise<readonly string[]> => {
  // Out of its own service a command would outlive that service's stop.
  if (/\/dori-(?:lanes|work)\.slice\//.test(cgroup)) return [];
  const prefix = await scopeIn(run, WORK_SLICE).catch((e: unknown) => {
    throw new HeavyAdmissionError(e instanceof Error ? e.message : String(e));
  });
  if (!prefix) {
    warn("LANE_SCOPE_WARNING systemd user scopes unavailable; running without a limit");
    return [];
  }
  const r = await run(LIMIT_WORK, { timeoutMs: 5000 });
  if (r.code !== 0) throw new HeavyAdmissionError(`cannot limit ${WORK_SLICE}: ${r.err}`);
  return prefix;
};

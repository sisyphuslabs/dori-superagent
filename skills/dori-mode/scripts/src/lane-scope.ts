import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { FlowDeps } from "./done-flow.ts";
import type { Lane } from "./registry.ts";
import type { Runner } from "./run.ts";

type Slice = NonNullable<Lane["slice"]>;
export type LaneScope = {
  readonly slice: Slice;
  readonly prefix: readonly string[];
  readonly env: Record<string, string>;
};
const parent = "dori-lanes";

/** Ends every process of the lane, whatever its parent or session. The answer goes into the close receipt. */
export const stopSlice = async (run: Runner, unit: string): Promise<string> => {
  // Never revert the parent or an unrelated unit from a damaged record.
  if (!/^dori-lanes-[a-f0-9]+\.slice$/.test(unit)) return `invalid lane slice: ${unit}`;
  const r = await run(["systemctl", "--user", "stop", unit], { timeoutMs: 15_000 });
  const stopped = r.code === 0 ? `${unit} stopped` : `${unit} not stopped: ${r.err.slice(0, 160)}`;
  if (r.code !== 0) {
    const state = await run(["systemctl", "--user", "show", "--property=ActiveState", "--property=LoadState", unit], {
      timeoutMs: 5000,
    });
    if (state.code !== 0 || !/^(ActiveState=inactive|LoadState=not-found)$/m.test(state.out))
      return `${stopped}; limits kept`;
  }
  const revert = await run(["systemctl", "--user", "revert", unit], { timeoutMs: 5000 });
  return revert.code === 0 ? stopped : `${stopped}; not reverted: ${revert.err.slice(0, 160)}`;
};

export const startSlice = async (deps: FlowDeps, key: string, warnings: string[]): Promise<LaneScope | undefined> => {
  const limits = deps.config.laneScope;
  if (!limits) return;
  if (process.platform !== "linux" || deps.config.laneRuntime === "omo-host") {
    warnings.push("LANE_SCOPE_WARNING laneScope needs a Linux terminal lane; launching without limits");
    return;
  }
  // A dash creates a sub-slice. Hex keeps keys flat; a fresh suffix isolates repeated keys and starts counters at zero.
  const id = Buffer.from(key).toString("hex") + crypto.randomUUID().replaceAll("-", "");
  const unit = `${parent}-${id}.slice`;
  const prefix = await scopeIn(deps.run, unit);
  if (!prefix) {
    warnings.push("LANE_SCOPE_WARNING systemd user scopes unavailable; launching without limits");
    return;
  }
  const ctl = async (...args: string[]): Promise<string> => {
    const r = await deps.run(["systemctl", "--user", ...args], { timeoutMs: 5000 });
    if (r.code !== 0) throw new Error(`laneScope ${args[0]} failed: ${r.err}`);
    return r.out;
  };
  // Keep the slice alive after its last scope exits so watch can still read memory.events.
  try {
    await ctl("start", unit);
    await ctl("set-property", `${parent}.slice`, "MemoryMax=85%");
    await ctl(
      "set-property",
      unit,
      `MemoryMax=${Math.floor(limits.memoryMaxGb * 2 ** 30)}`,
      "MemorySwapMax=0",
      `CPUWeight=${limits.cpuWeight}`,
    );
    const group = await ctl("show", "--property=ControlGroup", "--value", unit);
    if (!group.endsWith(`/${parent}.slice/${unit}`)) throw new Error(`missing control group for ${unit}`);
    const events = join(deps.cgroupRoot ?? "/sys/fs/cgroup", group, "memory.events");
    readFileSync(events, "utf8");
    const env: Record<string, string> = {};
    for (const name of ["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"]) {
      const value = (deps.env ?? process.env)[name];
      if (value) env[name] = value;
    }
    return { slice: { unit, events }, prefix, env };
  } catch (error) {
    throw new Error(`${String(error)}; ${await stopSlice(deps.run, unit)}`, { cause: error });
  }
};

/** The argv that runs a command in a slice, first in line when memory runs out; undefined without systemd user scopes. */
export const scopeIn = async (run: Runner, unit: string): Promise<string[] | undefined> => {
  const check = async (prefix: string[]) => {
    const result = await run([...prefix, "sh", "-c", "command -v choom || true"], { timeoutMs: 5000 });
    if (result.code === 124) throw new Error(`laneScope probe timed out: ${result.err}`);
    return result;
  };
  let prefix = scopePrefix(unit, true);
  let probe = await check(prefix);
  // Older managers may accept the scope but not OOMPolicy. Use only the flags that worked.
  if (probe.code !== 0 && probe.code !== 127) {
    prefix = scopePrefix(unit, false);
    probe = await check(prefix);
  }
  if (probe.code !== 0) return;
  return probe.out ? [...prefix, "choom", "-n", "500", "--"] : prefix;
};

const scopePrefix = (unit: string, policy: boolean): string[] => [
  "systemd-run",
  "--user",
  "--scope",
  "--quiet",
  "--collect",
  `--slice=${unit}`,
  "-p",
  "TimeoutStopSec=10s",
  ...(policy ? ["-p", "OOMPolicy=continue"] : []),
  "--",
];

/** oom_kill counts victims even when the kernel ran out of memory outside the lane. */
export const memoryKill = (lane: Lane): Lane["reason"] => {
  if (process.platform !== "linux" || !lane.slice || lane.reason) return;
  try {
    const events = readFileSync(lane.slice.events, "utf8");
    if (!/^oom_kill [1-9]\d*$/m.test(events)) return;
    return /^oom [1-9]\d*$/m.test(events) ? "memory limit" : "shared memory limit";
  } catch (error) {
    // A concurrent close or a reboot removes the cgroup.
    if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENODEV")) return;
    throw error;
  }
};

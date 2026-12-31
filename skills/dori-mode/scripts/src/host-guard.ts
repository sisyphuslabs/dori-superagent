import { totalmem } from "node:os";

import { cgroupMemoryFiles, usableMemory } from "../../../../src/host.ts";
import type { GuardThresholds } from "./config.ts";
import { type ChosenRuntimes, type Runner, runtimesFor } from "./run.ts";
import { listSessions } from "./sessions.ts";

/** Free swap in GB, or why there is no number: the machine has no swap, or it could not be read. */
type SwapFree = number | "none" | "unknown";

export type HostSample = {
  readonly load1: number;
  readonly memFreePct: number;
  readonly diskFreeGb: number;
  readonly swapFreeGb: SwapFree;
  readonly panes: number;
};

const num = (s: string | undefined, fallback: number): number => {
  const n = Number(s);
  return Number.isFinite(n) ? n : fallback;
};

/** Load, then free memory as the last read: what heavy admission decides on, with nothing slow after the memory read. */
export type LoadMemory = Pick<HostSample, "load1" | "memFreePct"> & {
  /** False when the value above is the guard's quiet fallback (0 load, 100% free) rather than a reading. */
  readonly loadKnown: boolean;
  readonly memKnown: boolean;
  /** All the memory memFreePct is a share of: a cgroup's limit when that is what runs out first. */
  readonly memTotalGb: number;
};

/** The cgroup limits this process runs under; empty where there is no cgroup v2. */
const readCgroup = async (run: Runner): Promise<ReadonlyMap<string, string>> => {
  const files = cgroupMemoryFiles((await run(["cat", "/proc/self/cgroup"])).out);
  if (!files.length) return new Map();
  // One process for every level. grep exits 2 when a level has no such file, as the root never does.
  const lines = (await run(["grep", "-s", "", ...files])).out.split("\n");
  const contentOf = (path: string) =>
    lines.flatMap((line) => (line.startsWith(`${path}:`) ? [line.slice(path.length + 1)] : [])).join("\n");
  return new Map(files.map((path) => [path, contentOf(path)]));
};

/** `floorPct` is the share of free memory the caller stops at: it picks the level to report (usableMemory). */
export const sampleLoadMemory = async (run: Runner, floorPct: number): Promise<LoadMemory> => {
  const load = await run(["sysctl", "-n", "vm.loadavg"]);
  const loadLinux = load.code === 0 ? null : await run(["cat", "/proc/loadavg"]);
  const loadText =
    (load.code === 0 ? load.out.replace(/[{}]/g, "").trim() : (loadLinux?.out ?? "")).split(/\s+/)[0] ?? "";
  // Only digits are a reading: an empty or garbled output is unknown, not a load of 0.
  const loadRead = /^\d+(\.\d+)?$/.test(loadText) ? Number(loadText) : Number.NaN;
  const loadKnown = (load.code === 0 || loadLinux?.code === 0) && Number.isFinite(loadRead);
  const load1 = loadKnown ? loadRead : 0;
  const mp = await run(["memory_pressure", "-Q"]);
  const cgroup = mp.code === 0 ? null : await readCgroup(run);
  const memory = cgroup ? usableMemory((await run(["cat", "/proc/meminfo"])).out, cgroup, floorPct) : undefined;
  const pressure = mp.code === 0 ? /free percentage: (\d+)%/.exec(mp.out)?.[1] : undefined;
  const memRead = mp.code === 0 ? Number(pressure) : memory ? (memory.freeGb / memory.totalGb) * 100 : Number.NaN;
  const memKnown = Number.isFinite(memRead);
  const memTotalGb = memory?.totalGb ?? totalmem() / 1024 ** 3;
  return { load1, memFreePct: memKnown ? memRead : 100, loadKnown, memKnown, memTotalGb };
};

const sampleSwap = async (run: Runner): Promise<SwapFree> => {
  const mac = /free = ([\d.]+)M/.exec((await run(["sysctl", "-n", "vm.swapusage"])).out)?.[1];
  if (mac !== undefined) return num(mac, 0) / 1024;
  const meminfo = (await run(["cat", "/proc/meminfo"])).out;
  const [total, free] = ["SwapTotal", "SwapFree"].map(
    (key) => new RegExp(`^${key}:\\s*(\\d+) kB`, "m").exec(meminfo)?.[1],
  );
  if (total === undefined || free === undefined) return "unknown";
  return total === "0" ? "none" : Number(free) / 1_048_576;
};

export const sampleHost = async (
  run: Runner,
  floorPct: number,
  dataPath = "/",
  rts: ChosenRuntimes = runtimesFor({}, process.env, run),
): Promise<HostSample> => {
  const { load1, memFreePct } = await sampleLoadMemory(run, floorPct);
  const df = await run(["df", "-k", dataPath]);
  const diskFreeGb = num(df.out.split("\n").at(-1)?.trim().split(/\s+/)[3], 0) / 1_048_576;
  const swapFreeGb = await sampleSwap(run);
  // A failed session list (no runtime, a refused call) is -1, never 0: an unknown count must not pass the guard.
  const panes = await listSessions(rts).then(
    (sessions) => sessions.length,
    () => -1,
  );
  return { load1, memFreePct, diskFreeGb, swapFreeGb, panes };
};

export const alertReasons = (s: HostSample, t: GuardThresholds): string[] => {
  const r: string[] = [];
  if (s.load1 > t.loadAlert) r.push(`load ${s.load1.toFixed(0)} > ${t.loadAlert}`);
  if (s.memFreePct < t.memFreeMinPct) r.push(`memory free ${+s.memFreePct.toFixed(1)}% < ${t.memFreeMinPct}%`);
  if (s.diskFreeGb < t.diskFreeMinGb) r.push(`disk free ${s.diskFreeGb.toFixed(0)} GB < ${t.diskFreeMinGb} GB`);
  if (t.panesMax > 0 && s.panes < 0) r.push("session count unknown");
  if (t.panesMax > 0 && s.panes > t.panesMax) r.push(`panes ${s.panes} > ${t.panesMax}`);
  return r;
};

export type GuardState = { alerting: boolean; computeReady?: boolean };

export const guardTick = (s: HostSample, t: GuardThresholds, state: GuardState): string[] => {
  const out: string[] = [];
  const reasons = alertReasons(s, t);
  const alerting = reasons.length > 0;
  if (alerting !== state.alerting) {
    out.push(
      alerting
        ? `HOST_GUARD ALERT ${reasons.join(" | ")}`
        : `HOST_GUARD CLEAR load ${s.load1.toFixed(0)}, memory free ${+s.memFreePct.toFixed(1)}%, disk free ${s.diskFreeGb.toFixed(0)} GB, swap free ${typeof s.swapFreeGb === "number" ? `${s.swapFreeGb.toFixed(1)} GB` : s.swapFreeGb}`,
    );
    state.alerting = alerting;
  }
  const ready = s.load1 < t.loadOk;
  if (ready !== state.computeReady) {
    out.push(
      ready
        ? `HOST_GUARD COMPUTE_READY load ${s.load1.toFixed(0)} < ${t.loadOk}`
        : `HOST_GUARD COMPUTE_BUSY load ${s.load1.toFixed(0)}`,
    );
    state.computeReady = ready;
  }
  return out;
};

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { freemem, totalmem } from "node:os";

const sysctlMemoryLevel = (): string =>
  execFileSync("sysctl", ["-n", "kern.memorystatus_level"], { encoding: "utf8", timeout: 2000 });

const KB_PER_GB = 1024 ** 2;
const BYTES_PER_GB = 1024 ** 3;

export type Memory = { readonly totalGb: number; readonly freeGb: number };

/** The files that hold the cgroup v2 memory limit of this process and of each group above it, from /proc/self/cgroup. */
export const cgroupMemoryFiles = (selfCgroup: string): string[] => {
  const own = /^0::(.*)$/m.exec(selfCgroup)?.[1];
  if (own === undefined) return [];
  const parts = own.split("/").filter(Boolean);
  return [...parts, ""].flatMap((_, up) => {
    const dir = ["/sys/fs/cgroup", ...parts.slice(0, parts.length - up)].join("/");
    return ["max", "current", "stat"].map((name) => `${dir}/memory.${name}`);
  });
};

/**
 * The memory this process may still use: the machine's, or a cgroup's where its limit leaves less (a container, a
 * systemd MemoryMax). The kernel kills inside a full cgroup however much the machine has. File cache and reclaimable
 * slab count as free, as they do in MemAvailable.
 *
 * Callers stop at a share of the total (`floorPct`), so the level with the least room above that share decides: a small
 * roomy container must not hide a machine that is almost full, nor a large machine a full container.
 */
export const usableMemory = (
  meminfo: string,
  cgroup: ReadonlyMap<string, string>,
  floorPct: number,
): Memory | undefined => {
  const bytes = (text: string | undefined): number => (/^\d+$/.test(text?.trim() ?? "") ? Number(text) : Number.NaN);
  const field = (text: string | undefined, key: string): number =>
    Number(new RegExp(`^${key}:?\\s+(\\d+)`, "m").exec(text ?? "")?.[1] ?? Number.NaN);
  const total = field(meminfo, "MemTotal");
  const available = field(meminfo, "MemAvailable");
  if (!(total > 0) || Number.isNaN(available)) return undefined;
  const room = (m: Memory): number => m.freeGb - (floorPct / 100) * m.totalGb;
  let least: Memory = { totalGb: total / KB_PER_GB, freeGb: available / KB_PER_GB };
  for (const [path, limit] of cgroup) {
    if (!path.endsWith("/memory.max")) continue;
    const dir = path.slice(0, -"max".length);
    const stat = cgroup.get(`${dir}stat`);
    const cache = ["active_file", "inactive_file", "slab_reclaimable"].map((key) => field(stat, key) || 0);
    const used = bytes(cgroup.get(`${dir}current`)) - cache.reduce((sum, part) => sum + part, 0);
    // No limit reads "max", which is not a number and so never the least.
    const max = bytes(limit);
    const level = { totalGb: max / BYTES_PER_GB, freeGb: Math.max(0, max - used) / BYTES_PER_GB };
    if (room(level) < room(least)) least = level;
  }
  return least;
};

const readText = (path: string): string | undefined => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined; // no such file: this process has no limit there
  }
};

/** The hourly loop starts nothing below this share of free memory. */
export const MEM_FREE_MIN_PCT = 10;

export const machineFreePct = (read: (path: string) => string | undefined = readText): number => {
  const files = cgroupMemoryFiles(read("/proc/self/cgroup") ?? "");
  const cgroup = new Map(files.map((path): [string, string] => [path, read(path) ?? ""]));
  const memory = usableMemory(read("/proc/meminfo") ?? "", cgroup, MEM_FREE_MIN_PCT);
  return Math.round((memory ? memory.freeGb / memory.totalGb : freemem() / totalmem()) * 100);
};

/**
 * Percent of memory available to start new work. On Linux, usableMemory decides. On macOS os.freemem() is only the
 * truly free pages (inactive and cached pages excluded), which sits near 0-5% on a healthy Mac, so the kernel's own
 * available-memory level (the figure behind Activity Monitor's memory pressure) is used there instead.
 */
export function memFreePct(
  platform: string = process.platform,
  readLevel: () => string = sysctlMemoryLevel,
  freePct: () => number = machineFreePct,
): number {
  if (platform === "darwin") {
    try {
      const level = Number(readLevel().trim());
      if (Number.isFinite(level) && level >= 0 && level <= 100) return Math.round(level);
    } catch {
      // fall through to freemem(): a missing sysctl must not stop the loop from reading memory at all
    }
  }
  return freePct();
}

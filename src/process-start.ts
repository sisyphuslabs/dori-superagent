import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

// USER_HZ, the unit of /proc/<pid>/stat times, is 100 on every Linux architecture Bun runs on.
const TICK_MS = 10;

/** `id` names one process for good: a later process with the same pid has another. `at` is its start on the wall clock. */
export type ProcessStart = { id: string; at: number };

function linuxStart(pid: number): ProcessStart {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  // The command name may hold spaces and ')'. After it come fields 3 and up; field 22 is the start, in ticks since boot.
  const ticks = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]);
  const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  const bootSeconds = Number(/^btime (\d+)$/m.exec(readFileSync("/proc/stat", "utf8"))?.[1]);
  return { id: `${boot}:${ticks}`, at: bootSeconds * 1000 + ticks * TICK_MS };
}

function darwinStart(pid: number): ProcessStart {
  // The locale and the time zone change what ps prints, and two processes must read the same id.
  const text = execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], {
    encoding: "utf8",
    env: { LC_ALL: "C", TZ: "UTC" },
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 2000,
  }).trim();
  return { id: text, at: Date.parse(`${text} UTC`) };
}

/** Undefined when this host does not tell: the process is gone, hidden from this user, or the platform has no reader. */
export function processStart(pid: number): ProcessStart | undefined {
  try {
    const start =
      process.platform === "linux" ? linuxStart(pid) : process.platform === "darwin" ? darwinStart(pid) : undefined;
    return start && Number.isFinite(start.at) ? start : undefined;
  } catch {
    return undefined;
  }
}

import { readFileSync } from "node:fs";

// Linux retains a process ID after exit until the parent reaps it. A stopped worker
// or a process with a surviving thread can still own work. Keep it on any doubt.
export function pidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
  if (process.platform !== "linux") return true;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // The command name may itself contain spaces and ')'. Fields 3 and 20 are state and thread count.
    const fields = stat.slice(stat.lastIndexOf(") ") + 2).split(" ");
    return fields[17] !== "1" || (fields[0] !== "Z" && fields[0] !== "X");
  } catch {
    return true;
  }
}

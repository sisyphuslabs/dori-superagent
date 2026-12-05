import { readFileSync } from "node:fs";

/** Kills every background process a fixture script appended the pid of, so a test's forked `sleep` dies with it. */
export const killGrandchild = (pidFile: string): void => {
  let pids: string[] = [];
  try {
    pids = readFileSync(pidFile, "utf8").split("\n").filter(Boolean);
  } catch {
    return; // never started
  }
  for (const pid of pids) {
    try {
      process.kill(Number(pid), "SIGKILL");
    } catch {
      // already gone
    }
  }
};

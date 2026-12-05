/**
 * The shared runner's `killGroup` contract at its own boundary: the budget bounds the command and everything it forked.
 * A child killed by the budget comes back as 124 with what it wrote; a child that exited on its own keeps its code even
 * when a grandchild held the pipes; a child killed by another signal is never reported as a clean exit. Without
 * `killGroup` the runner is unchanged: output trimmed, or untouched with `preserveOutput`.
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { run } from "../src/run.ts";
import { withState } from "./channel-fakes.ts";
import { killGrandchild } from "./run-fixtures.ts";

/**
 * Fails unless every pid in the file is gone or a zombie: a killed orphan stays a zombie until its new parent reaps it,
 * and a container's PID 1 may never do so, so "still answers kill 0" does not mean "still running".
 */
const allDead = (pidFile: string): void => {
  for (const pid of readFileSync(pidFile, "utf8").split("\n").filter(Boolean)) {
    const stat = Bun.spawnSync(["ps", "-o", "stat=", "-p", pid]).stdout.toString().trim();
    expect(stat === "" || stat.startsWith("Z")).toBe(true);
  }
};

// Inline `bash -c`, not a fresh script file: macOS scans a new executable on first run, which can eat a short budget
// before the first line is printed.
test("a killed child's forked grandchild dies with the group, and what was written comes back with the 124", () =>
  withState(async (stateDir) => {
    const pidFile = join(stateDir, "grandchild.pid");
    try {
      const r = await run(
        ["/bin/bash", "-c", `echo 렌더 시작; echo 원인 >&2; sleep 30 & echo $! >> ${pidFile}; wait`],
        { timeoutMs: 1_000, killGroup: true },
      );
      expect(r).toEqual({ code: 124, out: "렌더 시작", err: "killed by SIGKILL (timeout)\n원인" });
      allDead(pidFile);
    } finally {
      killGrandchild(pidFile);
    }
  }));

test("a child that exits on its own keeps its code even when a grandchild held the pipes until the budget", () =>
  withState(async (stateDir) => {
    const pidFile = join(stateDir, "grandchild.pid");
    try {
      const r = await run(["/bin/bash", "-c", `echo 끝; sleep 30 & echo $! >> ${pidFile}; exit 0`], {
        timeoutMs: 1_000,
        killGroup: true,
      });
      expect(r.code).toBe(0);
      expect(r.out).toBe("끝");
      expect(r.err).toContain("held the output open past the budget");
      allDead(pidFile);
    } finally {
      killGrandchild(pidFile);
    }
  }));

test("a child killed by a signal of its own is reported as killed, not as a clean exit", async () => {
  const r = await run(["/bin/bash", "-c", "kill -SEGV $$"], { timeoutMs: 5_000, killGroup: true });
  expect(r.code).toBe(124);
  expect(r.err).toBe("killed by SIGSEGV");
});

test("without killGroup a command that exits normally returns its output trimmed, or untouched with preserveOutput", async () => {
  const trimmed = await run(["/bin/sh", "-c", "printf '  답\\n\\n'; printf 'warn\\n' >&2"]);
  expect(trimmed).toEqual({ code: 0, out: "답", err: "warn" });
  const kept = await run(["/bin/sh", "-c", "printf '  답\\n\\n'"], { preserveOutput: true });
  expect(kept.out).toBe("  답\n\n");
  expect((await run(["/bin/sh", "-c", "exit 3"])).code).toBe(3);
});

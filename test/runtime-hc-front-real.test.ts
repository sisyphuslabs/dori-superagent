import { expect, test } from "bun:test";

import { spawnExec } from "../src/runtime/exec.ts";
import { foregroundGroup } from "../src/runtime/hc/front.ts";

// Real processes on a real terminal. The root is a shell with a job in the background and one in front: a shell whose
// own child waits for input, so both command lines stand still once the child has printed.
const CHILD = "echo up; read -r _";
const FRONT = `sh -c "${CHILD}"; :`;

test("the group in front is found among real processes, and on Linux without a table of the whole machine", async () => {
  let said = "";
  const up = Promise.withResolvers<void>();
  const root = Bun.spawn(
    ["bash", "--norc", "--noprofile", "-m", "-c", `sleep 600 & echo job $!; sh -c '${FRONT}'; :`],
    {
      env: process.env,
      terminal: {
        cols: 80,
        rows: 24,
        data: (_, data) => {
          said += new TextDecoder().decode(data);
          if (said.includes("up")) up.resolve();
        },
      },
    },
  );
  const asked: string[] = [];
  try {
    await up.promise;
    const group = await foregroundGroup(async (cmd, argv) => {
      asked.push(cmd);
      return spawnExec(cmd, argv);
    }, root.pid);
    const found = group?.processes.map((p) => p.argv.join(" ")).sort();
    expect(found).toEqual([`sh -c ${CHILD}`, `sh -c ${FRONT}`]);
    expect(group?.processes.some((p) => p.pid === group.pgid)).toBe(true);
    expect(asked).toEqual(process.platform === "linux" ? [] : ["ps"]);
  } finally {
    // It leads a group of its own, so the end of the terminal does not reach it.
    const job = Number(/job (\d+)/.exec(said)?.[1]);
    if (job) process.kill(job, "SIGKILL");
    root.terminal?.close();
    root.kill("SIGKILL");
    await root.exited;
  }
});

// What the done commands and a close by hand answer, and exit with, for a lane the watcher has already verified.
import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { type Lane, Registry, statusOf, withStatus } from "../src/registry.ts";
import { run } from "../src/run.ts";
import { withState } from "./fakes.ts";

const cli = join(import.meta.dir, "../src/cli.ts");
const at = "2026-01-01T12:00:00.000Z";
// Its one Done signal is a file that is not there, so a close finds the signal dead without leaving the machine.
const claimed: Lane = {
  key: "closing-lane",
  title: "demo",
  thread: "none",
  brief: "/briefs/demo.md",
  done: "file result.json",
  claim: { at, evidence: "result.json written", emitted: true },
  openedAt: at,
};

test.each([
  { command: "object-done", flags: ["--reason", "too late"], says: ["REFUSED closing-lane"], after: "verified-done" },
  {
    command: "claim-done",
    flags: ["--evidence", "result.json written"],
    says: ["NOT_CLAIMED closing-lane"],
    after: "verified-done",
  },
  // A close by hand reads the signal, refuses, and reopens the lane, which no other command could do.
  {
    command: "close",
    flags: [],
    says: ["SIGNAL NOT file result.json", "REFUSED closing-lane", "LANE_NOT_DONE closing-lane"],
    after: "not-done",
  },
])("dori $command on a verified lane exits 2 and leaves it $after", async ({ command, flags, says, after }) => {
  const state = withState();
  try {
    const config = join(state.dir, "config.json");
    writeFileSync(config, JSON.stringify({ stateDir: state.dir, defaultCwd: state.dir, hooks: {} }));
    const registry = new Registry(state.dir);
    await registry.write(withStatus(claimed, "verified-done", "Done signals read back live", at));
    const env = ["env", `DORI_CONFIG=${config}`, `DORI_STATE_DIR=${state.dir}`];
    const r = await run([...env, process.execPath, cli, command, "closing-lane", ...flags]);
    const said = r.out.trim().split("\n");
    expect(said).toHaveLength(says.length);
    for (const [i, start] of says.entries()) expect(said[i]).toStartWith(start);
    expect(r.code).toBe(2);
    const stored = await registry.read("closing-lane");
    expect(stored && statusOf(stored)).toBe(after);
  } finally {
    state.done();
  }
});

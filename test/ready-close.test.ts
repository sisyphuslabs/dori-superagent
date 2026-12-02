import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { ready, report, startLane } from "../src/lanes.ts";
import { audit } from "../src/loop-audit.ts";
import { readyClosePass } from "../src/ready-close.ts";
import { setup } from "./harness-setup.ts";

const HOUR = 3_600_000;

describe("ready close pass", () => {
  test("closes a READY lane with no PR after two hours and tells the lead once", async () => {
    const { w, d, lead, brief } = setup();
    const lane = await startLane(d, "report-lane", brief, { group: "w1" });
    await ready(d, "report-lane", "could not reproduce, no PR", ["evidence/REPRO.md"]);
    w.panes.get(lane.paneId)!.status = "idle";
    w.clock += HOUR;
    expect(await readyClosePass(d)).toEqual([]);
    expect(d.store.lane("report-lane")?.status).toBe("ready");
    w.clock += HOUR;
    expect(await readyClosePass(d)).toEqual([{ key: "report-lane", action: "closed" }]);
    const closed = d.store.lane("report-lane")!;
    expect(closed.status).toBe("done");
    expect(closed.log.at(-1)?.text).toBe("closed by watchdog");
    expect(w.panes.has(lane.paneId)).toBe(false);
    expect(lead.received.at(-1)).toContain("[WATCHDOG] report-lane READY 2시간 지나 자동으로 닫음");
    expect(await readyClosePass(d)).toEqual([]);
  });

  test("closes it even when its pane is already gone", async () => {
    const { w, d, brief } = setup();
    const lane = await startLane(d, "gone-lane", brief, { group: "w1" });
    await ready(d, "gone-lane", "done", ["note.txt"]);
    w.panes.delete(lane.paneId);
    w.clock += 3 * HOUR;
    expect(await readyClosePass(d)).toEqual([{ key: "gone-lane", action: "closed" }]);
    expect(d.store.lane("gone-lane")?.status).toBe("done");
  });

  test("leaves a lane with a PR and a chat lane for the lead", async () => {
    const { w, d, brief } = setup();
    writeFileSync(join(d.store.root, "config.json"), JSON.stringify({ chatLanes: ["discord-chat"] }));
    await startLane(d, "pr-lane", brief, { group: "w1" });
    await ready(d, "pr-lane", "fixed", ["https://github.com/o/r/pull/7"]);
    await startLane(d, "discord-chat", brief, { group: "w1" });
    await ready(d, "discord-chat", "answered", ["note.txt"]);
    w.clock += 10 * HOUR;
    expect(await readyClosePass(d)).toEqual([]);
    expect(d.store.lane("pr-lane")?.status).toBe("ready");
    expect(d.store.lane("discord-chat")?.status).toBe("ready");
  });

  test("closes a lane once every PR in its evidence is merged or closed, not while one is open", async () => {
    const { w, d, lead, brief } = setup();
    const lane = await startLane(d, "pr-lane", brief, { group: "w1" });
    await ready(d, "pr-lane", "fixed", ["https://github.com/o/r/pull/7", "https://github.com/o/s/pull/8"]);
    w.panes.get(lane.paneId)!.status = "idle";
    const state: Record<string, string> = { "o/r#7": "MERGED", "o/s#8": "OPEN" };
    w.gh = (argv) => ({ code: 0, stdout: JSON.stringify({ state: state[`${argv[4]}#${argv[2]}`] }) });
    expect(await readyClosePass(d)).toEqual([]);
    state["o/s#8"] = "CLOSED";
    expect(await readyClosePass(d)).toEqual([{ key: "pr-lane", action: "closed" }]);
    expect(d.store.lane("pr-lane")?.status).toBe("done");
    expect(lead.received.at(-1)).toContain("[WATCHDOG] pr-lane PR이 합쳐지거나 닫혀서 자동으로 닫음");
  });

  test("a report after READY keeps the lane ready, so it can still be closed", async () => {
    const { d, brief } = setup();
    await startLane(d, "late-note", brief, { group: "w1" });
    await ready(d, "late-note", "done", ["note.txt"]);
    await report(d, "late-note", "one more note after READY", "waiting");
    expect(d.store.lane("late-note")?.status).toBe("ready");
  });

  test("the hourly audit does not flag chat lanes that stay open on purpose", async () => {
    const { w, d, brief } = setup();
    writeFileSync(join(d.store.root, "config.json"), JSON.stringify({ chatLanes: ["discord-chat"] }));
    await startLane(d, "discord-chat", brief, { group: "w1" });
    await startLane(d, "work", brief, { group: "w1" });
    w.clock += 10 * HOUR;
    const run = { at: 0, synced: [], findings: [] as string[], started: [], held: [], asked: [] };
    await audit(d, run as unknown as Parameters<typeof audit>[1]);
    expect(run.findings).toEqual(["work working, no report for 10h"]);
  });
});

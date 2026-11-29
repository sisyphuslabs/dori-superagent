import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { ready, startLane } from "../src/lanes.ts";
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
});

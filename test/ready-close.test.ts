import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { ready, report, startLane } from "../src/lanes.ts";
import { audit } from "../src/loop-audit.ts";
import { readyCloseLine, readyClosePass } from "../src/ready-close.ts";
import { scanText, dueIncidents } from "../skills/dori-mode/scripts/src/incidents.ts";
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

  test("a pane still finishing its own turn is deferred to the next pass, not reported as a failed close", async () => {
    const { w, d, lead, brief } = setup();
    const lane = await startLane(d, "pr-lane", brief, { group: "w1" });
    await ready(d, "pr-lane", "fixed", ["https://github.com/o/r/pull/7"]);
    w.gh = () => ({ code: 0, stdout: JSON.stringify({ state: "MERGED" }) });
    lead.received.length = 0;
    w.panes.get(lane.paneId)!.status = "working";
    // A `failed` close is what the incident scanner counted as a fault on every pass; a wait is reported as deferred.
    expect(await readyClosePass(d)).toEqual([
      { key: "pr-lane", action: "deferred", detail: "lane pr-lane pane is working; let it finish first" },
    ]);
    expect(d.store.lane("pr-lane")?.status).toBe("ready");
    expect(lead.received).toEqual([]);
    w.panes.get(lane.paneId)!.status = "idle";
    expect(await readyClosePass(d)).toEqual([{ key: "pr-lane", action: "closed" }]);
    expect(d.store.lane("pr-lane")?.status).toBe("done");
  });

  test("a write that lands while the close is probing is not rolled back by the deferred pass", async () => {
    const { w, d, brief } = setup();
    await startLane(d, "pr-lane", brief, { group: "w1" });
    await ready(d, "pr-lane", "fixed", ["https://github.com/o/r/pull/7"]);
    w.gh = () => ({ code: 0, stdout: JSON.stringify({ state: "MERGED" }) });
    // The pass holds a lane snapshot from the top of the loop; this write lands between that read and the probe's answer.
    const ran = { at: d.now() + 5_000, kind: "report" as const, text: "a note that arrived mid-pass" };
    const racing = {
      ...d,
      runtimes: {
        for: () => ({
          probe: async () => {
            const lane = d.store.lane("pr-lane")!;
            d.store.saveLane({ ...lane, log: [...lane.log, ran] });
            return { status: "working", shellInFront: false };
          },
        }),
      },
    };
    expect(await readyClosePass(racing as unknown as typeof d)).toHaveLength(1);
    expect(d.store.lane("pr-lane")?.log.map((e) => e.text)).toContain(ran.text);
  });

  test("a blocked or error pane is not deferred: it never moves itself, so the close keeps failing for a person", async () => {
    const { w, d, brief } = setup();
    await startLane(d, "stuck-lane", brief, { group: "w1" });
    await ready(d, "stuck-lane", "fixed", ["https://github.com/o/r/pull/7"]);
    w.gh = () => ({ code: 0, stdout: JSON.stringify({ state: "MERGED" }) });
    for (const status of ["blocked", "error"] as const) {
      const stuck = { ...d, runtimes: { for: () => ({ probe: async () => ({ status, shellInFront: false }) }) } };
      expect(await readyClosePass(stuck as unknown as typeof d)).toEqual([
        { key: "stuck-lane", action: "failed", detail: `lane stuck-lane pane is ${status}; let it finish first` },
      ]);
      expect(d.store.lane("stuck-lane")?.status).toBe("ready");
    }
  });

  test("a close that fails for another reason is still reported as failed, not swallowed", async () => {
    const { w, d, brief } = setup();
    await startLane(d, "broken-lane", brief, { group: "w1" });
    await ready(d, "broken-lane", "fixed", ["https://github.com/o/r/pull/7"]);
    w.gh = () => ({ code: 0, stdout: JSON.stringify({ state: "MERGED" }) });
    const broken = { ...d, runtimes: { for: () => ({ probe: () => Promise.reject(new Error("probe blew up")) }) } };
    expect(await readyClosePass(broken as unknown as typeof d)).toEqual([
      { key: "broken-lane", action: "failed", detail: "probe blew up" },
    ]);
    expect(d.store.lane("broken-lane")?.status).toBe("ready");
  });

  test("a deferral is logged as waiting, so the incident scanner never files it as a fault", () => {
    const at = "2026-12-04T12:00:00.000Z";
    const line = readyCloseLine({
      key: "pr-lane",
      action: "deferred",
      detail: "lane pr-lane pane is working; let it finish first",
    });
    expect(line).toBe("READY_CLOSE pr-lane waiting: lane pr-lane pane is working; let it finish first");
    expect(scanText({ offsets: {}, seen: {} }, "watchdog.err.log", line, at).seen).toEqual({});
    // A lane key may hold a fault word (`KEY_RE` allows it, and the corpus uses fix-rate-limit-error): FAULT matches
    // substrings, so the exemption has to cover the whole line rather than rely on the word `waiting`.
    const faultKey = readyCloseLine({
      key: "fix-rate-limit-error",
      action: "deferred",
      detail: "lane fix-rate-limit-error pane is working; let it finish first",
    });
    const repeated = [faultKey, faultKey, faultKey].join("\n");
    expect(dueIncidents(scanText({ offsets: {}, seen: {} }, "watchdog.err.log", repeated, at), 3)).toEqual([]);
    // The failed form of the same key is still counted: only the deferral is exempt.
    const failed = readyCloseLine({ key: "stuck", action: "failed", detail: "lane stuck pane is blocked" });
    expect(Object.keys(scanText({ offsets: {}, seen: {} }, "watchdog.err.log", failed, at).seen)).toEqual([
      "READY_CLOSE stuck failed: lane stuck pane is blocked",
    ]);
    const stuck = readyCloseLine({ key: "fix-rate-limit-error", action: "failed", detail: "pane is blocked" });
    expect(Object.keys(scanText({ offsets: {}, seen: {} }, "watchdog.err.log", stuck, at).seen)).toHaveLength(1);
  });

  test("a deployment's own noise list cannot switch the deferral exemption off", () => {
    const line = readyCloseLine({
      key: "fix-rate-limit-error",
      action: "deferred",
      detail: "lane fix-rate-limit-error pane is working; let it finish first",
    });
    // `incidents.noise` replaces DEFAULT_NOISE, so the exemption has to live outside it.
    const custom = ["^gateway ready"];
    const text = [line, line, line].join("\n");
    expect(
      dueIncidents(
        scanText({ offsets: {}, seen: {} }, "watchdog.err.log", text, "2026-12-04T12:00:00.000Z", custom),
        3,
      ),
    ).toEqual([]);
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

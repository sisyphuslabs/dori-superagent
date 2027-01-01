import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_CONCURRENCY, mapConcurrent } from "../src/concurrency.ts";
import { dutyTick } from "../src/duty.ts";
import { startLane } from "../src/lanes.ts";
import { World, href } from "./fake.ts";

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function barrier(count: number) {
  let arrived = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  const gate = deferred<void>();
  return {
    get maxInFlight() {
      return maxInFlight;
    },
    async enter<T>(run: () => Promise<T>): Promise<T> {
      maxInFlight = Math.max(maxInFlight, ++inFlight);
      if (++arrived >= count) gate.resolve();
      await gate.promise;
      try {
        return await run();
      } finally {
        inFlight -= 1;
      }
    },
  };
}

const tick = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

function setupIntercepted(intercept: (base: World["exec"]) => World["exec"]) {
  const w = new World();
  w.exec = intercept(w.exec);
  const d = w.deps();
  const lead = w.addPane("w1:p1", "idle");
  d.store.setRole("lead", href("w1:p1"));
  const brief = join(d.store.root, "brief.md");
  writeFileSync(brief, "Fix the flaky login test.");
  return { w, d, lead, brief };
}

describe("mapConcurrent", () => {
  test("returns [] for empty input and clamps non-positive limits", async () => {
    expect(DEFAULT_CONCURRENCY).toBe(6);
    let called = 0;
    expect(
      await mapConcurrent([], DEFAULT_CONCURRENCY, async () => {
        called += 1;
        return called;
      }),
    ).toEqual([]);
    expect(called).toBe(0);

    let inFlight = 0;
    let peak = 0;
    const out = await mapConcurrent([1, 2, 3], 0, async (n) => {
      peak = Math.max(peak, ++inFlight);
      await Promise.resolve();
      inFlight -= 1;
      return n * 2;
    });
    expect(out).toEqual([2, 4, 6]);
    expect(peak).toBe(1);
  });

  test("enforces concurrency limit and preserves input order when later items finish earlier", async () => {
    const items = [10, 20, 30, 40, 50];
    const gates = items.map(() => deferred<void>());
    const started: number[] = [];
    let inFlight = 0;
    let peak = 0;

    const pending = mapConcurrent(items, 2.9, async (item, index) => {
      started.push(index);
      peak = Math.max(peak, ++inFlight);
      await gates[index]!.promise;
      inFlight -= 1;
      return `${item}@${index}`;
    });

    await tick();
    expect(started).toEqual([0, 1]);
    expect(inFlight).toBe(2);

    // Finish items 1..4 before index 0 so completion order differs from input order.
    for (const i of [1, 2, 3, 4]) {
      gates[i]!.resolve();
      await tick();
    }
    expect(started).toEqual([0, 1, 2, 3, 4]);
    expect(inFlight).toBe(1);

    gates[0]!.resolve();
    expect(await pending).toEqual(["10@0", "20@1", "30@2", "40@3", "50@4"]);
    expect(peak).toBe(2);
  });

  test("propagates rejection and stops starting queued items", async () => {
    const gate0 = deferred<void>();
    const gate1 = deferred<void>();
    const started: number[] = [];

    const pending = mapConcurrent([0, 1, 2, 3], 2, async (item) => {
      started.push(item);
      if (item === 0) {
        await gate0.promise;
        throw new Error("worker boom");
      }
      if (item === 1) await gate1.promise;
      return item;
    });

    await tick();
    expect(started).toEqual([0, 1]);
    gate0.resolve();
    await expect(pending).rejects.toThrow("worker boom");
    gate1.resolve();
    await tick();
    expect(started).toEqual([0, 1]);
  });
});

describe("dutyTick concurrency", () => {
  test("flushes panes concurrently in inboxPanes order and isolates a failing pane", async () => {
    const sync = barrier(3);
    const holdP2 = deferred<void>();
    const seen = new Set<string>();
    let armed = false;

    const { w, d, lead } = setupIntercepted((base) => async (cmd, argv, options) => {
      if (armed && cmd === "herdr" && argv[0] === "pane" && argv[1] === "get") {
        const id = String(argv[2]);
        if ((id === "w1:p2" || id === "w1:p3" || id === "w1:p4") && !seen.has(id)) {
          seen.add(id);
          const res = await sync.enter(() => base(cmd, argv, options));
          if (id === "w1:p2") await holdP2.promise;
          return res;
        }
      }
      const res = await base(cmd, argv, options);
      if (armed && cmd === "herdr" && argv[0] === "agent" && argv[1] === "prompt" && argv[2] === "w1:p4") {
        holdP2.resolve();
      }
      return res;
    });

    const [p2, p3, p4] = [w.addPane("w1:p2", "idle"), w.addPane("w1:p3", "idle"), w.addPane("w1:p4", "idle")];
    w.promptFails.set("w1:p3", "p3 exploded");
    for (const id of ["w1:p1", "w1:p2", "w1:p3", "w1:p4"])
      d.store.enqueue(href(id), { at: w.clock, from: "cli", text: `to ${id}` });
    const expectedOrder = d.store.inboxPanes().map((r) => r.id);

    armed = true;
    const events = await dutyTick(d);
    expect(sync.maxInFlight).toBe(3);
    expect(events.map((e) => e.pane)).toEqual(expectedOrder);
    expect(events).toContainEqual({ pane: "w1:p1", action: "flushed" });
    expect(events).toContainEqual({ pane: "w1:p2", action: "flushed" });
    expect(events).toContainEqual({
      pane: "w1:p3",
      action: "delivery-ambiguous",
      detail: expect.stringContaining("p3 exploded"),
    });
    expect(events).toContainEqual({ pane: "w1:p4", action: "flushed" });
    expect([p2.received, p3.received, p4.received]).toEqual([["to w1:p2"], [], ["to w1:p4"]]);
    expect(lead.received.filter((m) => m.includes("to w1:p1"))).toHaveLength(1);
    expect(lead.received.filter((m) => m.includes("[DELIVERY-AMBIGUOUS w1:p3]"))).toHaveLength(1);
    expect(w.dutyCounts.at(-1)).toEqual({ ticks: 1, flushed: 3, nudges: 0, escalations: 0, lost: 0, stuck: 0 });
  });

  test("probes lanes concurrently, isolates errors, re-reads before save, and serializes lead alerts", async () => {
    const sync = barrier(5);
    const holdA = deferred<void>();
    const seen = new Set<string>();
    const watchedPanes = new Set<string>();
    let [paneA, paneB, paneD, paneE] = ["", "", "", ""];
    let armed = false;

    const { w, d, lead, brief } = setupIntercepted((base) => async (cmd, argv, options) => {
      if (armed && cmd === "herdr" && argv[0] === "pane" && argv[1] === "get") {
        const id = String(argv[2]);
        if (watchedPanes.has(id) && !seen.has(id)) {
          seen.add(id);
          return sync.enter(async () => {
            if (id === paneB) throw new Error("probe exploded");
            if (id === paneE) d.store.saveLane({ ...d.store.lane("lane-e")!, status: "ready" });
            if (id === paneA) await holdA.promise;
            const res = await base(cmd, argv, options);
            if (id === paneD) holdA.resolve();
            return res;
          });
        }
      }
      return base(cmd, argv, options);
    });

    const lanes = [];
    for (const key of ["lane-a", "lane-b", "lane-c", "lane-d", "lane-e"]) {
      lanes.push(await startLane(d, key, brief, { group: "w1" }));
      w.clock += 1;
    }
    const [a, b, c, dLane, eLane] = lanes;
    if (!a || !b || !c || !dLane || !eLane) throw new Error("missing lane");
    [paneA, paneB, paneD, paneE] = [a.paneId, b.paneId, dLane.paneId, eLane.paneId];
    for (const l of lanes) watchedPanes.add(l.paneId);

    for (const l of [a, b, eLane]) w.panes.get(l.paneId)!.status = "idle";
    for (const l of [c, dLane]) w.panes.delete(l.paneId);
    w.clock = eLane.createdAt + 10 * 60_000;

    armed = true;
    const events = await dutyTick(d);
    expect(sync.maxInFlight).toBe(5);
    expect(events).toEqual([
      { lane: "lane-a", action: "nudge-1" },
      { lane: "lane-b", action: "lane-failed", detail: "probe exploded" },
      { lane: "lane-c", action: "lost" },
      { lane: "lane-d", action: "lost" },
    ]);
    expect(d.store.lane("lane-e")).toMatchObject({ status: "ready", nudges: 0 });
    expect(lead.received.filter((m) => m.includes("[LOST lane-c]"))).toHaveLength(1);
    expect(lead.received.filter((m) => m.includes("[LOST lane-d]"))).toHaveLength(1);
    expect(w.dutyCounts.at(-1)).toEqual({ ticks: 1, flushed: 0, nudges: 1, escalations: 0, lost: 2, stuck: 0 });
  });
});

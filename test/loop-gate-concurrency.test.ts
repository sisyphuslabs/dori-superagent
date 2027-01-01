import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { mergeGate } from "../src/gate.ts";
import { ready, startLane } from "../src/lanes.ts";
import { audit, HOUR } from "../src/loop-audit.ts";
import { reviewSandbox } from "../src/review-sandbox.ts";
import type { LoopRun } from "../src/store-types.ts";
import { setup as setupHarness } from "./harness-setup.ts";
import { setup as setupLoop } from "./loop-setup.ts";

type Deferred = { promise: Promise<void>; resolve: () => void };

function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function barrier(count: number): { arrive: () => void; ready: Promise<void> } {
  const gate = deferred();
  let seen = 0;
  return { ready: gate.promise, arrive: () => (++seen === count ? gate.resolve() : undefined) };
}

const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });

describe("loop + gate + review-sandbox concurrency", () => {
  test("loop sync() checks backlog items concurrently in deterministic order", async () => {
    const allStarted = barrier(3);
    const [g1, g2, g3] = [deferred(), deferred(), deferred()];
    const gateFor = (num: string) => (num === "1" ? g1 : num === "2" ? g2 : g3);
    const started: string[] = [];
    let active = false;

    const { w, d, add, tick } = setupLoop({
      exec: (inner) => async (cmd, argv, opts) => {
        if (active && cmd === "gh" && argv[1] === "view") {
          const num = String(argv[2]);
          started.push(num);
          allStarted.arrive();
          await gateFor(num).promise;
          if (num === "3") {
            g2.resolve();
            return ok(JSON.stringify({ state: "MERGED" }));
          }
          if (num === "2") {
            g1.resolve();
            return { code: 1, stdout: "", stderr: "rate limited" };
          }
          return ok(JSON.stringify({ state: "CLOSED" }));
        }
        return inner(cmd, argv, opts);
      },
    });
    w.gh = () => ({ code: 0, stdout: JSON.stringify({ state: "OPEN" }) });

    add("item-a", { source: "acme/app#1" });
    w.clock += 1000;
    add("item-b", { source: "acme/app#2" });
    w.clock += 1000;
    add("item-c", { priority: 1 });
    await tick({ maxStarts: 1 });
    await ready(d, "item-c", "PR up", ["https://github.com/acme/app/pull/3"]);

    active = true;
    const runPromise = tick({ maxStarts: 0 });
    await allStarted.ready;
    expect(started).toHaveLength(3);
    g3.resolve();

    const run = await runPromise;
    expect(run.synced).toEqual(["item-a dropped (acme/app#1 closed)", "item-c done (PR merged)"]);
    expect(run.findings).toEqual([
      "gh: gh issue view acme/app#2: rate limited",
      "item-c READY and its PR merged: dori done item-c",
    ]);
    expect(d.store.item("item-a")!.status).toBe("dropped");
    expect(d.store.item("item-b")!.status).toBe("open");
    expect(d.store.item("item-c")!.status).toBe("done");
  });

  test("loop audit() probes lanes concurrently in deterministic findings order", async () => {
    const allProbing = barrier(3);
    const gates = new Map<string, Deferred>();
    const order: string[] = [];
    let active = false;

    const { w, d, brief } = setupLoop({
      exec: (inner) => async (cmd, argv, opts) => {
        if (active && cmd === "herdr" && argv[0] === "pane" && argv[1] === "get") {
          const paneId = String(argv[2]);
          const gate = gates.get(paneId);
          if (gate) {
            order.push(paneId);
            allProbing.arrive();
            await gate.promise;
          }
          if (paneId === laneC.paneId) gateB.resolve();
          if (paneId === laneB.paneId) {
            gateA.resolve();
            return { code: 1, stdout: "", stderr: "herdr daemon down" };
          }
        }
        return inner(cmd, argv, opts);
      },
    });
    const laneA = await startLane(d, "lane-a", brief, { group: "w1" });
    w.clock += 1000;
    const laneB = await startLane(d, "lane-b", brief, { group: "w1" });
    w.clock += 1000;
    const laneC = await startLane(d, "lane-c", brief, { group: "w1" });
    w.panes.get(laneA.paneId)!.status = "working";
    w.panes.delete(laneC.paneId);
    w.clock += 4 * HOUR;
    const [gateA, gateB, gateC] = [deferred(), deferred(), deferred()];
    gates.set(laneA.paneId, gateA);
    gates.set(laneB.paneId, gateB);
    gates.set(laneC.paneId, gateC);
    const run: LoopRun = { at: w.clock, synced: [], findings: [], started: [], held: [], asked: [] };
    active = true;
    const auditPromise = audit(d, run);
    await allProbing.ready;
    expect(order).toHaveLength(3);
    gateC.resolve();
    await auditPromise;
    expect(run.findings).toEqual([
      "lane-a working, no report for 4h",
      expect.stringContaining("herdr: lane-b:"),
      `lane-c pane ${laneC.paneId} is gone`,
    ]);
  });

  test("reviewSandbox runs view, diff, and git sequence concurrently and cleans up on failure", async () => {
    const head = "e".repeat(40);
    const overlap = barrier(3);
    const [viewGate, diffGate, gitInitGate] = [deferred(), deferred(), deferred()];
    const gitSteps: string[] = [];

    const { d } = setupHarness();
    const exec = async (cmd: string, argv: readonly string[]) => {
      if (cmd === "gh" && argv[1] === "view" && argv.includes("--json"))
        return ok(JSON.stringify({ headRefOid: head }));
      if (cmd === "gh" && argv[1] === "view") {
        overlap.arrive();
        await viewGate.promise;
        return ok("PR title");
      }
      if (cmd === "gh" && argv[1] === "diff") {
        overlap.arrive();
        await diffGate.promise;
        return ok("diff --git a/a b/a");
      }
      if (cmd === "git") {
        const step = argv.includes("init") ? "init" : argv.includes("fetch") ? "fetch" : "checkout";
        gitSteps.push(step);
        if (step === "init") {
          overlap.arrive();
          await gitInitGate.promise;
        }
        return ok("");
      }
      return { code: 1, stdout: "", stderr: "unexpected" };
    };

    const sandboxPromise = reviewSandbox({ ...d, exec }, "o/r", 11, head);
    await overlap.ready;
    expect(gitSteps).toEqual(["init"]);
    diffGate.resolve();
    viewGate.resolve();
    gitInitGate.resolve();

    const dir = await sandboxPromise;
    expect(gitSteps).toEqual(["init", "fetch", "checkout"]);
    expect(readFileSync(join(dir, "pr.md"), "utf8")).toBe("PR title");
    expect(readFileSync(join(dir, "pr.diff"), "utf8")).toBe("diff --git a/a b/a");

    const failOverlap = barrier(3);
    const [failView, failInit] = [deferred(), deferred()];
    const failExec = async (cmd: string, argv: readonly string[]) => {
      if (cmd === "gh" && argv[1] === "view") {
        failOverlap.arrive();
        await failView.promise;
      } else if (cmd === "gh" && argv[1] === "diff") {
        failOverlap.arrive();
        return { code: 1, stdout: "", stderr: "diff failed" };
      } else if (cmd === "git" && argv.includes("init")) {
        failOverlap.arrive();
        await failInit.promise;
      }
      return ok("");
    };
    const failed = reviewSandbox({ ...d, exec: failExec }, "o/r", 12, head);
    await failOverlap.ready;
    failView.resolve();
    failInit.resolve();
    await expect(failed).rejects.toThrow("diff failed");
    expect(readdirSync(join(d.store.root, "review-sandbox")).filter((n) => n.startsWith("o__r_12-"))).toEqual([]);
    expect(existsSync(dir)).toBe(true);
  });

  test("gateRefusal runs checks and workflowRefusal concurrently with exact refusal priority", async () => {
    const head = "f".repeat(40);
    const run = {
      id: 1,
      workflow_id: 10,
      name: "ci",
      event: "pull_request",
      head_sha: head,
      status: "completed",
      conclusion: "action_required",
    };
    const pendingApi = ok(JSON.stringify({ total_count: 1, workflow_runs: [run] }));
    const errApi = { code: 1, stdout: "", stderr: "HTTP 403" };
    const chk = (bucket: string) => [{ name: "test", bucket }];
    const cases = [
      { checks: [], api: errApi, want: "no checks reported", outcome: "no_checks" },
      { checks: chk("fail"), api: pendingApi, want: "test=fail", outcome: "checks_red" },
      { checks: chk("skipping"), api: pendingApi, want: "every check was skipped", outcome: "checks_all_skipped" },
      { checks: chk("pass"), api: pendingApi, want: "ci=action_required", outcome: "workflow_pending" },
    ] as const;

    for (const c of cases) {
      const { w, d } = setupHarness();
      d.store.saveReceipt({ pr: "o/r#7", sha: head, verdict: "CLEAR", model: "default", at: w.clock, summary: "ok" });
      const bothStarted = barrier(2);
      const checksGate = deferred();
      const exec = async (cmd: string, argv: readonly string[]) => {
        if (cmd === "gh" && argv[1] === "view") return ok(JSON.stringify({ headRefOid: head }));
        if (cmd === "gh" && argv[1] === "checks") {
          bothStarted.arrive();
          await checksGate.promise;
          return ok(JSON.stringify(c.checks));
        }
        if (cmd === "gh" && argv[0] === "api") {
          bothStarted.arrive();
          return c.api;
        }
        return { code: 1, stdout: "", stderr: "unexpected" };
      };
      const pending = mergeGate({ ...d, exec }, "o/r#7");
      await bothStarted.ready;
      checksGate.resolve();
      await expect(pending).rejects.toThrow(c.want);
      expect(w.usage.at(-1)).toEqual({ name: "dori.merge_decided", outcome: c.outcome });
    }
  });
});

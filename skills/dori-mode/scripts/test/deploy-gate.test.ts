/** The deploy gate against a fake git: new code stays only when the live check passes, else the old commit comes back. */
import { expect, test } from "bun:test";

import { deploy } from "../src/deploy-gate.ts";
import type { EvalResult } from "../src/live-eval.ts";
import { parseArgs } from "node:util";

import { OPTIONS } from "../src/cli-options.ts";
import { deliverDeployTell } from "../src/deploy-tell.ts";
import { go, NEW, OLD, rig } from "./deploy-gate-rig.ts";

test("nothing new on the branch: no restart, no check, and the owner hears there was nothing to take", async () => {
  const r = rig({ tip: OLD });
  expect((await go(r)).outcome).toBe("nothing");
  expect(r.restarts()).toBe(0);
  expect(r.told[0]).toContain("새 코드가 없어요");
});

test("new code that passes the check stays, and the owner hears it with every scenario line", async () => {
  const r = rig();
  expect((await go(r)).outcome).toBe("deployed");
  expect(r.head()).toBe(NEW);
  expect(r.restarts()).toBe(1);
  expect(r.told[0]).toContain("시험 통과");
  expect(r.told[0]).toContain("통과 도리톡");
});

test("a failing scenario puts the old commit back, restarts on it, and blocks that tip", async () => {
  const r = rig({ results: [{ name: "디코도리", status: "fail", detail: "답 없음", ms: 600_000 }] });
  expect((await go(r)).outcome).toBe("rolled-back");
  expect(r.head()).toBe(OLD);
  expect(r.git).toContainEqual(["reset", "--hard", OLD]);
  expect(r.restarts()).toBe(2);
  expect(r.state.get("deploy-blocked")).toBe(NEW);
  expect(r.told[0]).toContain("되돌렸어요");
  expect(r.told[0]).toContain("실패 디코도리");
});

test("a skipped scenario beside a pass does not roll back; a service that will not restart does", async () => {
  const mixed: EvalResult[] = [
    { name: "디코도리", status: "skip", detail: "권한", ms: 0 },
    { name: "도리톡", status: "pass", detail: "ok", ms: 1 },
  ];
  expect((await go(rig({ results: mixed }))).outcome).toBe("deployed");
  expect((await go(rig({ stuck: ["com.dori.duty"] }))).outcome).toBe("rolled-back");
});

test("a tip that failed before is not taken again until the branch moves, unless forced", async () => {
  const r = rig({ blocked: NEW });
  expect((await go(r)).outcome).toBe("blocked");
  expect(r.head()).toBe(OLD);
  expect(r.told[0]).toContain("받지 않았어요");
  expect((await go(rig({ blocked: NEW }), true)).outcome).toBe("deployed");
});

test("a checkout someone moved during the check is left alone and the owner is told", async () => {
  const r = rig({ movedTo: "c".repeat(40), results: [{ name: "도리톡", status: "fail", detail: "x", ms: 1 }] });
  expect((await go(r)).outcome).toBe("rollback-failed");
  expect(r.git.some((a) => a[0] === "reset")).toBe(false);
  expect(r.told[0]).toContain("되돌리지 못했어요");
});

test("a branch that cannot fast-forward is reported and nothing restarts", async () => {
  const r = rig({ ff: { code: 128, out: "", err: "Not possible to fast-forward" } });
  expect((await go(r)).outcome).toBe("not-ff");
  expect(r.restarts()).toBe(0);
  expect(r.told[0]).toContain("못 받았어요");
});

test("a checkout on another branch or with edits is not touched: no fetch, no merge, the owner is told why", async () => {
  for (const o of [{ branch: "lane/oops" }, { dirty: " M src/cli.ts" }]) {
    const r = rig(o);
    expect((await go(r)).outcome).toBe("unsafe");
    expect(r.git.some((a) => a[0] === "fetch" || a[0] === "merge" || a[0] === "reset")).toBe(false);
    expect(r.told[0]).toContain("건드리지 않았어요");
  }
});

test("a deploy started while another runs waits its turn, then takes the tip itself", async () => {
  const r = rig();
  let tries = 0;
  const deps = { ...r.deps, lock: () => (++tries < 3 ? undefined : () => undefined) };
  expect((await deploy(deps, { remote: "mine", branch: "main" })).outcome).toBe("deployed");
  expect(tries).toBe(3);
});

test("a deploy that never gets the lock says nothing was deployed and how to retry", async () => {
  const r = rig({ locked: true });
  expect((await go(r)).outcome).toBe("busy");
  expect(r.git).toEqual([]);
  expect(r.told[0]).toContain("반영하지 못했어요");
});

test("a run killed after the fast-forward is checked next time, against the commit it replaced", async () => {
  const r = rig({ tip: NEW, results: [{ name: "도리톡", status: "fail", detail: "x", ms: 1 }] });
  r.state.set("deploy-pending", `${OLD} ${NEW}`);
  r.setHead(NEW);
  expect((await go(r)).outcome).toBe("rolled-back");
  expect(r.git).toContainEqual(["reset", "--hard", OLD]);
  expect(r.git.some((a) => a[0] === "fetch")).toBe(false);
  expect(r.state.get("deploy-pending")).toBe("");
});

test("edits made in the checkout during the check are not thrown away by the rollback", async () => {
  const r = rig({ results: [{ name: "도리톡", status: "fail", detail: "x", ms: 1 }], dirtyAfterMerge: " M src/x.ts" });
  expect((await go(r)).outcome).toBe("rollback-failed");
  expect(r.git.some((a) => a[0] === "reset")).toBe(false);
  expect(r.told[0]).toContain("손댄 파일");
});

test("without the check, a service that will not restart still rolls back", async () => {
  const r = rig({ stuck: ["com.dori.dorichat"] });
  expect((await go(r, false, false)).outcome).toBe("rolled-back");
  expect(r.head()).toBe(OLD);
  const fine = rig();
  expect((await go(fine, false, false)).outcome).toBe("deployed");
  expect(fine.told[0]).toContain("시험 생략");
});

test("a live checkout with a commit of its own is refused, not merged and rolled back to itself", async () => {
  const r = rig({ ahead: true });
  expect((await go(r)).outcome).toBe("unsafe");
  expect(r.git.some((a) => a[0] === "merge" && a[1] === "--ff-only")).toBe(false);
  expect(r.told[0]).toContain("없는 커밋");
});

test("every outcome the gate tells carries its own words; the three that must reach 지브 are told by the gate", async () => {
  const rolled = rig({ results: [{ name: "도리톡", status: "fail", detail: "x", ms: 1 }] });
  expect((await go(rolled)).outcome).toBe("rolled-back");
  expect(rolled.told[0]).toContain("되돌렸어요");
  const failed = rig({ movedTo: "c".repeat(40), results: [{ name: "도리톡", status: "fail", detail: "x", ms: 1 }] });
  expect((await go(failed)).outcome).toBe("rollback-failed");
  expect(failed.told[0]).toContain("되돌리지 못했어요");
  const check = rig({ changed: ["skills/dori-mode/scripts/src/messenger/discord-answers.ts"] });
  expect((await go(check)).outcome).toBe("needs-check");
  expect(check.told[0]).toContain("받지 않았어요");
  const done = rig();
  expect((await go(done)).outcome).toBe("deployed");
  expect(done.told[0]).toContain("반영, 시험 통과");
});

test("the gate names each outcome itself, and the commit it was taking, instead of leaving them to be read off the words", async () => {
  const r = rig();
  expect((await go(r)).outcome).toBe("deployed");
  expect(r.outcomes).toEqual([{ outcome: "deployed", to: NEW }]);
  const sameTip = rig({ tip: OLD });
  await go(sameTip);
  expect(sameTip.outcomes).toEqual([{ outcome: "nothing", to: OLD }]);
  const rolled = rig({ results: [{ name: "도리톡", status: "fail", detail: "x", ms: 1 }] });
  await go(rolled);
  expect(rolled.outcomes).toEqual([{ outcome: "rolled-back", to: NEW }]);
  const failed = rig({ movedTo: "c".repeat(40), results: [{ name: "도리톡", status: "fail", detail: "x", ms: 1 }] });
  await go(failed);
  expect(failed.outcomes).toEqual([{ outcome: "rollback-failed", to: NEW }]);
  const check = rig({ changed: ["skills/dori-mode/scripts/src/messenger/discord-answers.ts"] });
  await go(check);
  expect(check.outcomes).toEqual([{ outcome: "needs-check", to: NEW }]);
});

test("the gate's own outcomes, routed by the deploy-tell rules, reach 도리방 only for the three urgent ones", async () => {
  const room: { outcome: string; text: string }[] = [];
  const lead: { outcome: string; text: string }[] = [];
  const run = async (o: Parameters<typeof rig>[0]) => {
    const r = rig(o);
    const deps = {
      ...r.deps,
      tell: (t: Parameters<typeof r.deps.tell>[0]) =>
        deliverDeployTell(
          {
            now: () => Date.now(),
            room: (x: string) => void room.push({ outcome: t.outcome, text: x }),
            lead: (x: string) => void lead.push({ outcome: t.outcome, text: x }),
            sent: { read: () => undefined, write: () => undefined },
          },
          { outcome: t.outcome === "pkg" ? "rollback-failed" : t.outcome, ...(t.to ? { to: t.to } : {}), text: t.text },
        ).then(() => undefined),
    };
    return deploy(deps, { remote: "mine", branch: "main", force: (o as { force?: true }).force === true });
  };
  await run({ results: [{ name: "도리톡", status: "pass", detail: "", ms: 1 }] });
  await run({ tip: OLD });
  await run({ blocked: NEW });
  expect(room).toEqual([]);
  expect(lead.map((l) => l.outcome)).toEqual(["deployed", "nothing", "blocked"]);
  await run({ results: [{ name: "도리톡", status: "fail", detail: "x", ms: 1 }] });
  await run({ movedTo: "c".repeat(40), results: [{ name: "도리톡", status: "fail", detail: "x", ms: 1 }] });
  await run({ changed: ["skills/dori-mode/scripts/src/messenger/discord-answers.ts"] });
  expect(room.map((r) => r.outcome)).toEqual(["rolled-back", "rollback-failed", "needs-check"]);
  expect(lead.map((l) => l.outcome)).toEqual([
    "deployed",
    "nothing",
    "blocked",
    "rolled-back",
    "rollback-failed",
    "needs-check",
  ]);
});

test("a tokenizer-level deploy --background reaches the background branch (node:util parseArgs, cli-options boolean)", () => {
  const flags = parseArgs({
    args: ["--background", "--force"],
    allowPositionals: true,
    strict: false,
    options: OPTIONS,
  });
  expect(flags.values["background"]).toBe(true);
  expect(flags.values["force"]).toBe(true);
  expect(flags.positionals).toEqual([]);
});

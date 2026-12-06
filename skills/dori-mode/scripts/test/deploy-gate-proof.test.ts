/** The deploy gate's harder cases: what counts as proof, crash recovery, and changes it cannot check yet. */
import { expect, test } from "bun:test";

import { deploy } from "../src/deploy-gate.ts";
import type { EvalResult } from "../src/live-eval.ts";
import { go, NEW, OLD, rig } from "./deploy-gate-rig.ts";

test("a check where every scenario skipped proves nothing: rolled back, but not blocked, so it is tried again", async () => {
  const r = rig({ results: [{ name: "디코도리", status: "skip", detail: "권한", ms: 0 }] });
  expect((await go(r)).outcome).toBe("rolled-back");
  expect(r.told[0]).toContain("하나도 통과하지 못했어요");
  expect(r.told[0]).toContain("다시 배포");
  expect(r.state.get("deploy-blocked")).toBeUndefined();
});

test("a change to one service must pass that service's scenario, not just any", async () => {
  const results: EvalResult[] = [
    { name: "도리톡", status: "pass", detail: "", ms: 1 },
    { name: "맥손 머리", status: "skip", detail: "바쁨", ms: 1 },
  ];
  const r = rig({ results, changed: ["skills/dori-mode/scripts/src/mac-do.ts"] });
  expect((await go(r)).outcome).toBe("rolled-back");
  expect(r.told[0]).toContain("맥손 머리");
  expect((await go(rig({ results, changed: ["README.md"] }))).outcome).toBe("deployed");
});

test("a Discord change, which the gate cannot check yet, is not taken without --force", async () => {
  const r = rig({ changed: ["skills/dori-mode/scripts/src/messenger/discord-answers.ts"] });
  expect((await go(r)).outcome).toBe("needs-check");
  expect(r.git.some((a) => a[0] === "merge" && a[1] === "--ff-only")).toBe(false);
  expect(
    (await go(rig({ changed: ["skills/dori-mode/scripts/src/messenger/discord-answers.ts"] }), true)).outcome,
  ).toBe("deployed");
});

test("a rollback that died after its reset is finished first: services restarted on the old code", async () => {
  const r = rig({ tip: OLD });
  r.state.set("deploy-rollback", `${OLD} ${NEW}`);
  await go(r);
  expect(r.restarts()).toBe(1);
  expect(r.state.get("deploy-rollback")).toBe("");
  expect(r.told[0]).toContain("끊겼던 되돌리기");
});

test("packages that will not install roll back at once: no restart onto the new code, no check", async () => {
  const r = rig({ installFails: "lockfile out of date" });
  expect((await go(r)).outcome).toBe("rolled-back");
  expect(r.restarts()).toBe(1);
  expect(r.told[0]).toContain("패키지 설치 실패: lockfile out of date");
});

test("the in-progress mark is written before the merge, so a run that dies right after it is resumed", async () => {
  const r = rig();
  const marks: string[] = [];
  const write = r.deps.state.write;
  const deps = {
    ...r.deps,
    state: {
      ...r.deps.state,
      write: (n: string, v: string) => void (n === "deploy-pending" && marks.push(v), write(n, v)),
    },
    git: async (args: readonly string[]) => {
      if (args[0] === "merge" && args[1] === "--ff-only") expect(marks.at(-1)).toBe(`${OLD} ${NEW}`);
      return r.deps.git(args);
    },
  };
  expect((await deploy(deps, { remote: "mine", branch: "main" })).outcome).toBe("deployed");
  expect(marks.at(-1)).toBe("");
});

test("an error in the middle of the check still rolls the new code back", async () => {
  const r = rig();
  const deps = {
    ...r.deps,
    evaluate: async () => {
      throw new Error("statSync ENOENT");
    },
  };
  expect((await deploy(deps, { remote: "mine", branch: "main" })).outcome).toBe("rolled-back");
  expect(r.head()).toBe(OLD);
  expect(r.told[0]).toContain("시험 중 오류: statSync ENOENT");
});

test("services the restart left out are named to the owner, without failing the deploy", async () => {
  const r = rig();
  const deps = { ...r.deps, leftOut: () => ["com.dori.er"] };
  expect((await deploy(deps, { remote: "mine", branch: "main" })).outcome).toBe("deployed");
  expect(r.told[0]).toContain("다시 안 띄움(이 맥에 없거나 꺼 둠): com.dori.er");
});

test("the merge takes the exact commit the check was decided on", async () => {
  const r = rig();
  await go(r);
  expect(r.git).toContainEqual(["merge", "--ff-only", NEW]);
});

test("--force, the owner having checked it, waives an unverified check but never a real fail", async () => {
  const skipped: EvalResult[] = [{ name: "맥손 머리", status: "skip", detail: "잠김", ms: 1 }];
  expect((await go(rig({ results: skipped, changed: ["skills/dori-mode/scripts/src/mac-do.ts"] }), true)).outcome).toBe(
    "deployed",
  );
  const failed: EvalResult[] = [{ name: "맥손 머리", status: "fail", detail: "x", ms: 1 }];
  expect((await go(rig({ results: failed }), true)).outcome).toBe("rolled-back");
});

test("a rollback that could not happen leaves a mark, so the next deploy checks that code instead of saying nothing", async () => {
  const r = rig({ results: [{ name: "도리톡", status: "fail", detail: "x", ms: 1 }], dirtyAfterMerge: " M x" });
  expect((await go(r)).outcome).toBe("rollback-failed");
  expect(r.state.get("deploy-pending")).toBe(`${OLD} ${NEW}`);
});

test("a Safari extension change, which the deploy does not rebuild, needs the owner's check", async () => {
  const r = rig({ changed: ["skills/dori-mode/scripts/safari-ext/ext/background.js"] });
  expect((await go(r)).outcome).toBe("needs-check");
  expect(r.told[0]).toContain("사파리 확장");
});

test("a --force deploy that verified nothing says so instead of calling it a pass", async () => {
  const r = rig({ results: [{ name: "도리톡", status: "skip", detail: "x", ms: 1 }] });
  expect((await go(r, true)).outcome).toBe("deployed");
  expect(r.told[0]).toContain("확인 못 한 채 --force");
  expect(r.told[0]).not.toContain("시험 통과");
});

test("a Slack or Telegram change in cli-messenger.ts does not need the Discord check", async () => {
  const r = rig({ changed: ["skills/dori-mode/scripts/src/cli-messenger.ts"] });
  expect((await go(r)).outcome).toBe("deployed");
});

test("an interrupted rollback is not finished on a checkout someone edited since", async () => {
  const r = rig({ tip: OLD, dirty: " M x" });
  r.state.set("deploy-rollback", `${OLD} ${NEW}`);
  expect((await go(r)).outcome).toBe("unsafe");
  expect(r.restarts()).toBe(0);
});

test("a rollback whose old packages will not install keeps its mark, so the next deploy finishes it", async () => {
  const r = rig({ results: [{ name: "도리톡", status: "fail", detail: "x", ms: 1 }], installFails: "old lock" });
  expect((await go(r)).outcome).toBe("rolled-back");
  expect(r.state.get("deploy-rollback")).toBe(`${OLD} ${NEW}`);
  expect(r.told[0]).toContain("옛 코드 패키지 설치 실패");
});

test("the area patterns: every 맥손 module and 도리톡 path is covered", async () => {
  const { requiredScenarios } = await import("../src/deploy-areas.ts");
  for (const f of [
    "src/mac-goal.ts",
    "src/cli-mac.ts",
    "src/mac.ts",
    "src/mac-web.ts",
    "src/deploy-restart.ts",
    "src/cli-eval.ts",
  ])
    expect(requiredScenarios([`skills/dori-mode/scripts/${f}`]).has("맥손 머리")).toBe(true);
  expect(requiredScenarios(["skills/dori-mode/scripts/src/machine.ts"]).has("맥손 머리")).toBe(false);
  expect(requiredScenarios(["skills/dori-mode/scripts/src/messenger/doritalk-channel.ts"]).has("도리톡")).toBe(true);
});

test("--force never keeps code whose services did not come back or whose check crashed", async () => {
  expect((await go(rig({ stuck: ["com.dori.duty"] }), true)).outcome).toBe("rolled-back");
  const r = rig();
  const deps = {
    ...r.deps,
    evaluate: async () => {
      throw new Error("boom");
    },
  };
  expect((await deploy(deps, { remote: "mine", branch: "main", force: true })).outcome).toBe("rolled-back");
});

test("an interrupted rollback whose old code will not come back keeps its mark and says so", async () => {
  const r = rig({ tip: OLD, installFails: "old lock" });
  r.state.set("deploy-rollback", `${OLD} ${NEW}`);
  await go(r);
  expect(r.state.get("deploy-rollback")).toBe(`${OLD} ${NEW}`);
  expect(r.told[0]).toContain("마치지 못했어요");
});

test("the fixer opens its PRs on, and the deploy watches, the same branch: deployBranch", async () => {
  const { cfgOf } = await import("../src/fixer-places.ts");
  const { defaultConfig } = await import("../src/config.ts");
  const c = { ...defaultConfig("/tmp/x"), deployBranch: "main", liveRepo: "/live", incidents: { harness: ["d"] } };
  expect(cfgOf(c as never).branch).toBe("main");
  expect(cfgOf(c as never).live).toBe("/live");
});

test("the same code under another commit id (a rebase) is nothing to take, not a no-op merge", async () => {
  const r = rig({ sameTree: true });
  expect((await go(r)).outcome).toBe("nothing");
  expect(r.git.some((a) => a[0] === "merge" && a[1] === "--ff-only")).toBe(false);
  expect(r.told[0]).toContain("내용이 같음");
});

test("--force with the changed area's scenario failing, beside another that passed, still rolls back", async () => {
  const results: EvalResult[] = [
    { name: "도리톡", status: "fail", detail: "x", ms: 1 },
    { name: "도리 손", status: "pass", detail: "", ms: 1 },
  ];
  const r = rig({ results, changed: ["skills/dori-mode/scripts/src/messenger/doritalk-channel.ts"] });
  expect((await go(r, true)).outcome).toBe("rolled-back");
});

test("changed code no scenario covers is named in the result, so a pass is not read as proof of it", async () => {
  const r = rig({ changed: ["skills/dori-mode/scripts/src/heavy-lock.ts", "README.md"] });
  expect((await go(r)).outcome).toBe("deployed");
  expect(r.told[0]).toContain(
    "시험이 따로 없는 곳도 바뀜(전체 시험만 통과): skills/dori-mode/scripts/src/heavy-lock.ts",
  );
});

test("a dead run's untested code is checked even after the checkout moved on to another commit", async () => {
  const MOVED = "c".repeat(40);
  const r = rig({ tip: MOVED, results: [{ name: "도리톡", status: "fail", detail: "x", ms: 1 }] });
  r.state.set("deploy-pending", `${OLD} ${NEW}`);
  r.setHead(MOVED);
  expect((await go(r)).outcome).toBe("rolled-back");
  expect(r.git).toContainEqual(["reset", "--hard", OLD]);
});

test("an old 'not covered' note never shows up in a later deploy's result", async () => {
  const r = rig({ changed: ["README.md"] });
  r.state.set("deploy-uncovered", "src/old.ts");
  await go(r);
  expect(r.told[0]).not.toContain("src/old.ts");
});

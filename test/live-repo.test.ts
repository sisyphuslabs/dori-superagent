import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startLane } from "../src/lanes.ts";
import { liveBranchPass, resetLiveBranchWarning } from "../src/live-repo.ts";
import { spawnExec } from "../src/runtime/exec.ts";
import { setup } from "./harness-setup.ts";

const git = (cwd: string, ...a: string[]) =>
  Bun.spawnSync(["git", "-C", cwd, ...a])
    .stdout.toString()
    .trim();
const liveRepo = (root: string, extra: object = {}): string => {
  const live = mkdtempSync(join(tmpdir(), "dori-live-"));
  git(live, "init", "-q", "-b", "main");
  writeFileSync(join(live, "a.txt"), "a\n");
  git(live, "add", "a.txt");
  git(live, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "a");
  writeFileSync(join(root, "config.json"), JSON.stringify({ liveRepo: live, ...extra }));
  return live;
};
const realGit = (d: ReturnType<typeof setup>["d"]) => ({
  ...d,
  exec: ((cmd, argv, o) => (cmd === "git" ? spawnExec(cmd, argv, o) : d.exec(cmd, argv, o))) as typeof d.exec,
});

afterEach(() => resetLiveBranchWarning());

describe("a lane never works in the deployed checkout", () => {
  test("a brief that names it gets its own worktree, and the live checkout keeps its branch", async () => {
    const { d } = setup();
    const live = liveRepo(d.store.root);
    const brief = join(d.store.root, "b.md");
    writeFileSync(brief, `작업 저장소: ${live} (리드 체크아웃).\n파일: ${live}/a.txt\n상태: /x${live}-old 는 그대로`);
    const lane = await startLane(realGit(d), "fix-x", brief, { group: "w1" });
    const wt = join(d.store.root, "worktrees", "fix-x");
    const text = readFileSync(lane.brief, "utf8");
    expect(text).toContain(`작업 저장소: ${wt} (리드 체크아웃).`);
    expect(text).toContain(`파일: ${wt}/a.txt`);
    expect(text).toContain(`/x${live}-old`);
    expect(text.split("\n")[0]).toContain("브랜치 `lane/fix-x`");
    expect(git(wt, "rev-parse", "--abbrev-ref", "HEAD")).toBe("lane/fix-x");
    expect(git(live, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
  });

  test("a cwd inside it moves to the same place in the worktree; other briefs are untouched", async () => {
    const { d, brief } = setup();
    const live = liveRepo(d.store.root);
    const lane = await startLane(realGit(d), "in-live", brief, { group: "w1", cwd: live });
    expect(lane.cwd).toBe(join(d.store.root, "worktrees", "in-live"));
    const other = await startLane(realGit(d), "elsewhere", brief, { group: "w1" });
    expect(readFileSync(other.brief, "utf8").startsWith("Fix the flaky login test.")).toBe(true);
  });
});

describe("live branch pass", () => {
  test("tells the lead once when the live checkout leaves the deployed branch, again after it comes back", async () => {
    const { d, lead } = setup();
    const dd = realGit(d);
    const live = liveRepo(d.store.root);
    expect(await liveBranchPass(dd)).toBeUndefined();
    writeFileSync(join(d.store.root, "config.json"), JSON.stringify({ liveRepo: live, deployBranch: "main" }));
    expect(await liveBranchPass(dd)).toBeUndefined();
    git(live, "checkout", "-q", "-b", "lane/oops");
    expect(await liveBranchPass(dd)).toContain("main 가 아니라 lane/oops");
    expect(lead.received.at(-1)).toContain("[WATCHDOG] 배포본");
    expect(await liveBranchPass(dd)).toBeUndefined();
    git(live, "checkout", "-q", "main");
    expect(await liveBranchPass(dd)).toBeUndefined();
    git(live, "checkout", "-q", "lane/oops");
    expect(await liveBranchPass(dd)).toContain("lane/oops");
  });
});

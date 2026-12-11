import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { defaultConfig } from "../src/config.ts";
import { type FlowDeps, unpushedWork } from "../src/done-flow.ts";
import { type Lane, Registry } from "../src/registry.ts";
import { run, type Runner } from "../src/run.ts";
import { fakeClock } from "./fakes.ts";

// A squash merge leaves the branch's own commits on no remote once GitHub deletes the branch, so "reached a remote"
// alone blocked every squash-merged lane. These run real git in temp repos; only gh is answered by the test.

let root: string;
let repo: string;
let wt: string;
let archiveDir: string;
let head: string;
let prs: unknown[];
let ghCalls: string[][];

const git = async (cwd: string, ...args: string[]): Promise<string> => {
  const r = await run([
    "git",
    "-C",
    cwd,
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@example.com",
    "-c",
    "commit.gpgsign=false",
    ...args,
  ]);
  if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.err}`);
  return r.out;
};

const runner: Runner = async (argv, opts) => {
  if (argv[0] !== "gh") return run(argv, opts);
  ghCalls.push([...argv]);
  return { code: 0, out: JSON.stringify(prs), err: "" };
};

const lane = (): Lane => ({
  key: "demo-lane",
  title: "demo",
  thread: "none",
  brief: "/briefs/demo.md",
  done: "merged acme/app#1",
  cwd: repo,
  openedAt: "2026-01-01T11:00:00.000Z",
});

const deps = (): FlowDeps => ({
  run: runner,
  clock: fakeClock(Date.parse("2026-01-01T12:00:00.000Z")),
  registry: new Registry(join(root, "state")),
  config: { ...defaultConfig(root), stateDir: join(root, "state"), defaultCwd: repo, archiveDir },
  exists: existsSync,
  env: {},
});

const archive = (bundle: string): void => {
  mkdirSync(join(archiveDir, "demo-lane"), { recursive: true });
  writeFileSync(join(archiveDir, "demo-lane", "manifest.json"), JSON.stringify({ worktrees: [{ path: wt, bundle }] }));
};

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "dori-landed-"));
  repo = join(root, "repo");
  wt = join(root, "wt", "demo-lane");
  archiveDir = join(root, "archive");
  prs = [];
  ghCalls = [];
  mkdirSync(repo);
  await git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.txt"), "a\n");
  await git(repo, "add", "a.txt");
  await git(repo, "commit", "-q", "-m", "base");
  await git(repo, "remote", "add", "origin", "https://github.com/acme/app.git");
  await git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
  await git(repo, "worktree", "add", "-q", "-b", "demo-lane", wt);
  writeFileSync(join(wt, "b.txt"), "b\n");
  await git(wt, "add", "b.txt");
  await git(wt, "commit", "-q", "-m", "lane work");
  head = await git(wt, "rev-parse", "HEAD");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

test("a branch whose PR merged at this HEAD passes though its commits reached no remote", async () => {
  prs = [{ headRefOid: head, mergeCommit: { oid: "f00d" } }];
  expect(await unpushedWork(deps(), lane())).toEqual([]);
  expect(ghCalls).toEqual([
    [
      "gh",
      "pr",
      "list",
      "--repo",
      "acme/app",
      "--head",
      "demo-lane",
      "--state",
      "merged",
      "--json",
      "headRefOid,mergeCommit",
    ],
  ]);
});

test("a PR merged at another head still blocks", async () => {
  prs = [{ headRefOid: head, mergeCommit: { oid: "f00d" } }];
  expect(await unpushedWork(deps(), lane())).toEqual([]);
  prs = [{ headRefOid: await git(wt, "rev-parse", "HEAD~1"), mergeCommit: { oid: "f00d" } }];
  expect(await unpushedWork(deps(), lane())).toEqual([`unpushed work in ${wt}`]);
});

test("a worktree archived in a verified bundle holding HEAD passes", async () => {
  archive("demo-lane.bundle");
  await git(wt, "bundle", "create", join(archiveDir, "demo-lane", "demo-lane.bundle"), "demo-lane");
  expect(await unpushedWork(deps(), lane())).toEqual([]);
});

test("a corrupt bundle blocks", async () => {
  archive("demo-lane.bundle");
  await git(wt, "bundle", "create", join(archiveDir, "demo-lane", "demo-lane.bundle"), "demo-lane");
  expect(await unpushedWork(deps(), lane())).toEqual([]);
  writeFileSync(join(archiveDir, "demo-lane", "demo-lane.bundle"), "# v2 git bundle\nnot a bundle\n");
  expect(await unpushedWork(deps(), lane())).toEqual([`unpushed work in ${wt}`]);
});

test("a valid bundle without HEAD blocks", async () => {
  archive("demo-lane.bundle");
  await git(wt, "bundle", "create", join(archiveDir, "demo-lane", "demo-lane.bundle"), "demo-lane");
  expect(await unpushedWork(deps(), lane())).toEqual([]);
  archive("main.bundle");
  await git(repo, "bundle", "create", join(archiveDir, "demo-lane", "main.bundle"), "main");
  expect(await unpushedWork(deps(), lane())).toEqual([`unpushed work in ${wt}`]);
});

test("a tracked change blocks even when the PR merged at HEAD", async () => {
  prs = [{ headRefOid: head, mergeCommit: { oid: "f00d" } }];
  expect(await unpushedWork(deps(), lane())).toEqual([]);
  writeFileSync(join(wt, "b.txt"), "changed\n");
  expect(await unpushedWork(deps(), lane())).toEqual([`unpushed work in ${wt}`]);
});

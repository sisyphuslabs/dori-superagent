import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { defaultConfig } from "../src/config.ts";
import type { FlowDeps } from "../src/done-flow.ts";
import { type Lane, Registry } from "../src/registry.ts";
import { run } from "../src/run.ts";
import { fakeClock } from "./fakes.ts";

/** A real repo with origin/main and a lane worktree one commit ahead on no remote; only gh is answered by the test. */
export type Landed = {
  readonly root: string;
  readonly repo: string;
  readonly wt: string;
  readonly archiveDir: string;
  readonly laneDir: string;
  readonly head: string;
  prs: unknown[];
  ghFails: boolean;
  readonly ghCalls: string[][];
};

export const git = async (cwd: string, ...args: string[]): Promise<string> => {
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

export const landed = async (): Promise<Landed> => {
  const root = mkdtempSync(join(tmpdir(), "dori-landed-"));
  const repo = join(root, "repo");
  const wt = join(root, "wt", "demo-lane");
  const archiveDir = join(root, "archive");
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
  const head = await git(wt, "rev-parse", "HEAD");
  return {
    root,
    repo,
    wt,
    archiveDir,
    laneDir: join(archiveDir, "demo-lane"),
    head,
    prs: [],
    ghFails: false,
    ghCalls: [],
  };
};

export const lane = (fx: Landed): Lane => ({
  key: "demo-lane",
  title: "demo",
  thread: "none",
  brief: "/briefs/demo.md",
  done: "merged acme/app#1",
  cwd: fx.repo,
  openedAt: "2026-01-01T11:00:00.000Z",
});

export const deps = (fx: Landed): FlowDeps => ({
  run: async (argv, opts) => {
    if (argv[0] !== "gh") return run(argv, opts);
    fx.ghCalls.push([...argv]);
    return fx.ghFails ? { code: 1, out: "", err: "HTTP 502" } : { code: 0, out: JSON.stringify(fx.prs), err: "" };
  },
  clock: fakeClock(Date.parse("2026-01-01T12:00:00.000Z")),
  registry: new Registry(join(fx.root, "state")),
  config: {
    ...defaultConfig(fx.root),
    stateDir: join(fx.root, "state"),
    defaultCwd: fx.repo,
    archiveDir: fx.archiveDir,
  },
  exists: existsSync,
  env: {},
});

export const archive = (fx: Landed, bundle: string): void => {
  mkdirSync(fx.laneDir, { recursive: true });
  writeFileSync(join(fx.laneDir, "manifest.json"), JSON.stringify({ worktrees: [{ path: fx.wt, bundle }] }));
};

export const mergedAtHead = (fx: Landed): void => {
  fx.prs = [{ headRefOid: fx.head, mergeCommit: { oid: "f00d" } }];
};

export const ghArgv = (repo: string): string[] => [
  "gh",
  "pr",
  "list",
  "--repo",
  repo,
  "--head",
  "demo-lane",
  "--state",
  "merged",
  "--json",
  "headRefOid,mergeCommit",
];

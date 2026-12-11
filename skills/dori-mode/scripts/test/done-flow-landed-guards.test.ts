import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { unpushedWork } from "../src/done-flow.ts";
import { archive, deps, ghArgv, git, type Landed, landed, lane, mergedAtHead } from "./landed-fixture.ts";

let fx: Landed;
const check = () => unpushedWork(deps(fx), lane(fx));
const blocked = () => [`unpushed work in ${fx.wt}`];

beforeEach(async () => {
  fx = await landed();
});
afterEach(() => rmSync(fx.root, { recursive: true, force: true }));

test("the PR lookup takes owner/repo only from a github.com origin, in its https and ssh forms", async () => {
  mergedAtHead(fx);
  for (const url of ["git@github.com:acme/app.git", "ssh://git@github.com/acme/app", "https://github.com/acme/app/"]) {
    await git(fx.repo, "remote", "set-url", "origin", url);
    expect(await check()).toEqual([]);
  }
  expect(fx.ghCalls).toEqual([1, 2, 3].map(() => ghArgv("github.com/acme/app")));
});

test("a lookalike host or extra path segments in origin block without asking gh", async () => {
  mergedAtHead(fx);
  for (const url of [
    "https://evilgithub.com/acme/app.git",
    "https://github.com.evil.io/acme/app.git",
    "https://gitlab.com/github.com/acme/app.git",
    "git@evil.example:github.com/acme/app.git",
    "https://github.com/acme/app/extra.git",
    "https://github.com:8443/acme/app.git",
    "/srv/git/github.com/acme/app.git",
    "https:github.com/acme/app.git",
    "https://github.com/acme/extra/../app.git",
  ]) {
    await git(fx.repo, "remote", "set-url", "origin", url);
    expect({ url, reasons: await check() }).toEqual({ url, reasons: blocked() });
  }
  expect(fx.ghCalls).toEqual([]);
});

test("an origin with a leading or trailing space or tab names another remote path and gives no PR proof", async () => {
  mergedAtHead(fx);
  for (const url of [
    " git@github.com:acme/app.git",
    "git@github.com:acme/app.git ",
    "\thttps://github.com/acme/app",
    "https://github.com/acme/app\t",
  ]) {
    await git(fx.repo, "remote", "set-url", "origin", url);
    expect({ url, reasons: await check() }).toEqual({ url, reasons: blocked() });
  }
  expect(fx.ghCalls).toEqual([]);
});

test("a shared git dir whose path ends in a space still keeps the lane archive out of it", async () => {
  const store = join(fx.root, "store.git ");
  await git(fx.repo, "init", "-q", "--separate-git-dir", store);
  await git(fx.repo, "worktree", "repair");
  const laneDir = join(store, "demo-lane");
  mkdirSync(laneDir);
  await git(fx.wt, "bundle", "create", join(laneDir, "b.bundle"), "demo-lane");
  writeFileSync(join(laneDir, "manifest.json"), JSON.stringify({ worktrees: [{ path: fx.wt, bundle: "b.bundle" }] }));
  const d = deps(fx);
  const inGitDir = { ...d, config: { ...d.config, archiveDir: store } };
  expect(await unpushedWork(inGitDir, { ...lane(fx), worktrees: [fx.wt] })).toEqual(blocked());
});

test("a gh failure or a detached HEAD gives no merged-PR proof", async () => {
  mergedAtHead(fx);
  fx.ghFails = true;
  expect(await check()).toEqual(blocked());
  fx.ghFails = false;
  await git(fx.wt, "checkout", "-q", "--detach");
  expect(await unpushedWork(deps(fx), { ...lane(fx), worktrees: [fx.wt] })).toEqual(blocked());
});

test("a bundle outside the lane's archive folder blocks: absolute path, parent traversal or symlink", async () => {
  const outside = join(fx.archiveDir, "outside.bundle");
  mkdirSync(fx.laneDir, { recursive: true });
  await git(fx.wt, "bundle", "create", outside, "demo-lane");
  symlinkSync(outside, join(fx.laneDir, "link.bundle"));
  for (const bundle of [outside, "../outside.bundle", "link.bundle"]) {
    archive(fx, bundle);
    expect({ bundle, reasons: await check() }).toEqual({ bundle, reasons: blocked() });
  }
});

test("a lane archive folder in or around a worktree being closed, or in the repo's .git, blocks", async () => {
  const saved = async (dir: string): Promise<void> => {
    mkdirSync(dir, { recursive: true });
    await git(fx.wt, "bundle", "create", join(dir, "b.bundle"), "demo-lane");
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({ worktrees: [{ path: fx.wt, bundle: "b.bundle" }] }));
  };
  const closing = { ...lane(fx), worktrees: [fx.wt] };
  mkdirSync(fx.archiveDir, { recursive: true });
  for (const target of [join(fx.wt, "saved"), join(fx.repo, ".git", "saved")]) {
    await saved(target);
    rmSync(fx.laneDir, { force: true });
    symlinkSync(target, fx.laneDir);
    expect({ target, reasons: await unpushedWork(deps(fx), closing) }).toEqual({ target, reasons: blocked() });
  }
  const d = deps(fx);
  await saved(join(fx.wt, "archive", "demo-lane"));
  const inWorktree = { ...d, config: { ...d.config, archiveDir: join(fx.wt, "archive") } };
  expect(await unpushedWork(inWorktree, closing)).toEqual(blocked());
  const aroundWorktree = { ...d, config: { ...d.config, archiveDir: fx.root } };
  await saved(join(fx.root, "wt"));
  expect(await unpushedWork(aroundWorktree, { ...closing, key: "wt" })).toEqual(blocked());
});

test("a thin bundle that needs objects from the source repo blocks", async () => {
  archive(fx, "thin.bundle");
  await git(fx.wt, "bundle", "create", join(fx.laneDir, "thin.bundle"), "main..demo-lane");
  expect(await check()).toEqual(blocked());
});

test("a bundle whose header names HEAD but whose pack is truncated blocks", async () => {
  const path = join(fx.laneDir, "demo-lane.bundle");
  archive(fx, "demo-lane.bundle");
  await git(fx.wt, "bundle", "create", path, "demo-lane");
  const bytes = readFileSync(path);
  writeFileSync(path, bytes.subarray(0, bytes.length - 40));
  expect(await check()).toEqual(blocked());
});

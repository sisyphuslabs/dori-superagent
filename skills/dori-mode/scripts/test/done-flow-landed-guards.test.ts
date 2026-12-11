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
  ]) {
    await git(fx.repo, "remote", "set-url", "origin", url);
    expect({ url, reasons: await check() }).toEqual({ url, reasons: blocked() });
  }
  expect(fx.ghCalls).toEqual([]);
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

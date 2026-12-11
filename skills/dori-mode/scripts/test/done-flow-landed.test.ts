import { afterEach, beforeEach, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { unpushedWork } from "../src/done-flow.ts";
import { archive, deps, ghArgv, git, type Landed, landed, lane, mergedAtHead } from "./landed-fixture.ts";

// A squash merge leaves the branch's own commits on no remote once GitHub deletes the branch, so "reached a remote"
// alone blocked every squash-merged lane.

let fx: Landed;
const check = () => unpushedWork(deps(fx), lane(fx));
const blocked = () => [`unpushed work in ${fx.wt}`];

beforeEach(async () => {
  fx = await landed();
});
afterEach(() => rmSync(fx.root, { recursive: true, force: true }));

test("a branch whose PR merged at this HEAD passes though its commits reached no remote", async () => {
  mergedAtHead(fx);
  expect(await check()).toEqual([]);
  expect(fx.ghCalls).toEqual([ghArgv("github.com/acme/app")]);
});

test("a PR merged at another head still blocks", async () => {
  mergedAtHead(fx);
  expect(await check()).toEqual([]);
  fx.prs = [{ headRefOid: await git(fx.wt, "rev-parse", "HEAD~1"), mergeCommit: { oid: "f00d" } }];
  expect(await check()).toEqual(blocked());
});

test("a worktree archived in a verified bundle holding HEAD passes", async () => {
  archive(fx, "demo-lane.bundle");
  await git(fx.wt, "bundle", "create", join(fx.laneDir, "demo-lane.bundle"), "demo-lane");
  expect(await check()).toEqual([]);
});

test("a corrupt bundle blocks", async () => {
  archive(fx, "demo-lane.bundle");
  await git(fx.wt, "bundle", "create", join(fx.laneDir, "demo-lane.bundle"), "demo-lane");
  expect(await check()).toEqual([]);
  writeFileSync(join(fx.laneDir, "demo-lane.bundle"), "# v2 git bundle\nnot a bundle\n");
  expect(await check()).toEqual(blocked());
});

test("a valid bundle without HEAD blocks", async () => {
  archive(fx, "demo-lane.bundle");
  await git(fx.wt, "bundle", "create", join(fx.laneDir, "demo-lane.bundle"), "demo-lane");
  expect(await check()).toEqual([]);
  archive(fx, "main.bundle");
  await git(fx.repo, "bundle", "create", join(fx.laneDir, "main.bundle"), "main");
  expect(await check()).toEqual(blocked());
});

test("a tracked change blocks even when the PR merged at HEAD", async () => {
  mergedAtHead(fx);
  expect(await check()).toEqual([]);
  writeFileSync(join(fx.wt, "b.txt"), "changed\n");
  expect(await check()).toEqual(blocked());
});

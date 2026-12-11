import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import type { Runner } from "./run.ts";

/**
 * Commits on no remote are still safe when HEAD is exactly the head of a merged PR (a squash merge leaves the branch's own
 * commits nowhere once GitHub deletes the branch) or sits in a verified bundle the lane's archive lists for this worktree.
 */
export const savedElsewhere = async (
  run: Runner,
  archiveDir: string,
  laneKey: string,
  wt: string,
): Promise<boolean> => {
  const head = (await run(["git", "-C", wt, "rev-parse", "HEAD"])).out.trim();
  if (!/^[0-9a-f]{40,64}$/.test(head)) return false;
  return (await mergedAtHead(run, wt, head)) || (await archivedAtHead(run, join(archiveDir, laneKey), wt, head));
};

const githubRepo = (url: string): string | undefined =>
  /github\.com[/:]([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/.exec(url.trim())?.[1];

const mergedAtHead = async (run: Runner, wt: string, head: string): Promise<boolean> => {
  const branch = await run(["git", "-C", wt, "symbolic-ref", "--quiet", "--short", "HEAD"]);
  const origin = await run(["git", "-C", wt, "remote", "get-url", "origin"]);
  const repo = origin.code === 0 ? githubRepo(origin.out) : undefined;
  if (branch.code !== 0 || !branch.out.trim() || !repo) return false;
  const prs = await run([
    "gh",
    "pr",
    "list",
    "--repo",
    repo,
    "--head",
    branch.out.trim(),
    "--state",
    "merged",
    "--json",
    "headRefOid,mergeCommit",
  ]);
  if (prs.code !== 0) return false;
  try {
    const list: unknown = JSON.parse(prs.out);
    return Array.isArray(list) && list.some((pr: { headRefOid?: unknown } | null) => pr?.headRefOid === head);
  } catch {
    return false;
  }
};

/** `<archiveDir>/<lane>/manifest.json` is `{ worktrees: [{ path, bundle }] }`, a bundle path relative to the manifest. */
const archivedAtHead = async (run: Runner, dir: string, wt: string, head: string): Promise<boolean> => {
  let entries: unknown;
  try {
    entries = (JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as { worktrees?: unknown }).worktrees;
  } catch {
    return false;
  }
  if (!Array.isArray(entries)) return false;
  for (const entry of entries as ({ path?: unknown; bundle?: unknown } | null)[]) {
    if (typeof entry?.path !== "string" || typeof entry.bundle !== "string" || resolve(entry.path) !== resolve(wt))
      continue;
    const bundle = resolve(dir, entry.bundle);
    if ((await run(["git", "-C", wt, "bundle", "verify", "--quiet", bundle])).code !== 0) continue;
    const heads = await run(["git", "-C", wt, "bundle", "list-heads", bundle]);
    if (heads.code === 0 && heads.out.split("\n").some((line) => line.split(" ")[0] === head)) return true;
  }
  return false;
};

import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";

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

const NAME = /^[A-Za-z0-9_.-]+$/;

/** `github.com/<owner>/<repo>` from a github.com origin (https, ssh:// or scp form); any other host or path is refused. */
const githubRepo = (url: string): string | undefined => {
  const raw = url.trim();
  let path: string | undefined = /^git@github\.com:([^/]+\/[^/]+)$/.exec(raw)?.[1];
  if (path === undefined) {
    let u: URL;
    try {
      u = new URL(raw);
    } catch {
      return undefined;
    }
    const user = u.protocol === "ssh:" ? "git" : "";
    if (!["https:", "ssh:"].includes(u.protocol) || u.host !== "github.com" || u.username !== user) return undefined;
    if (u.password || u.search || u.hash) return undefined;
    path = /^\/([^/]+\/[^/]+?)\/?$/.exec(u.pathname)?.[1];
  }
  const parts = path?.replace(/\.git$/, "").split("/");
  if (parts?.length !== 2 || !parts.every((p) => NAME.test(p) && p !== "." && p !== "..")) return undefined;
  return `github.com/${parts.join("/")}`;
};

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

/** The canonical path of a regular file under `dir` (symlinks resolved), or undefined when it escapes or is not one. */
const fileInside = (dir: string, path: string): string | undefined => {
  try {
    const real = realpathSync(path);
    return real.startsWith(dir + sep) && statSync(real).isFile() ? real : undefined;
  } catch {
    return undefined;
  }
};

/**
 * `<archiveDir>/<lane>/manifest.json` is `{ worktrees: [{ path, bundle }] }`, the bundle a file inside that lane folder. The
 * bundle must restore HEAD on its own, so a thin or truncated one does not count.
 */
const archivedAtHead = async (run: Runner, laneDir: string, wt: string, head: string): Promise<boolean> => {
  let dir: string;
  let entries: unknown;
  try {
    dir = realpathSync(laneDir);
    const manifest = fileInside(dir, join(dir, "manifest.json"));
    if (!manifest) return false;
    entries = (JSON.parse(readFileSync(manifest, "utf8")) as { worktrees?: unknown }).worktrees;
  } catch {
    return false;
  }
  if (!Array.isArray(entries)) return false;
  for (const entry of entries as ({ path?: unknown; bundle?: unknown } | null)[]) {
    if (typeof entry?.path !== "string" || typeof entry.bundle !== "string" || resolve(entry.path) !== resolve(wt))
      continue;
    const bundle = fileInside(dir, resolve(dir, entry.bundle));
    if (bundle && (await restoresHead(run, bundle, head))) return true;
  }
  return false;
};

/** Fetches the bundle into an empty bare repo, with no access to the source object store, and requires HEAD there. */
const restoresHead = async (run: Runner, bundle: string, head: string): Promise<boolean> => {
  const tmp = mkdtempSync(join(tmpdir(), "dori-bundle-"));
  try {
    for (const argv of [
      ["git", "init", "-q", "--bare", tmp],
      ["git", "-C", tmp, "bundle", "verify", "--quiet", bundle],
      ["git", "-C", tmp, "fetch", "-q", bundle, "+refs/*:refs/archived/*"],
      ["git", "-C", tmp, "cat-file", "-e", `${head}^{commit}`],
    ])
      if ((await run(argv)).code !== 0) return false;
    return true;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
};

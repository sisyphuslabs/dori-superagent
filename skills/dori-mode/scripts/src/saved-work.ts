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
  checked: readonly string[],
): Promise<boolean> => {
  const head = await gitLine(run, ["-C", wt, "rev-parse", "HEAD"]);
  if (!head || !/^[0-9a-f]{40,64}$/.test(head)) return false;
  return (await mergedAtHead(run, wt, head)) || (await archivedAtHead(run, archiveDir, laneKey, wt, head, checked));
};

/**
 * The raw origin must be exactly one of these forms: git reads `https:github.com/...` as scp syntax for host `https`, and
 * a URL parser would also fold `..` segments away, so nothing is normalized before matching.
 */
const GITHUB_ORIGINS = [
  /^https:\/\/github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/,
  /^ssh:\/\/git@github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/,
  /^git@github\.com:([A-Za-z0-9-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/,
];

/** Git's output with only its own final newline removed, so a value that starts or ends in whitespace is kept as is. */
const gitLine = async (run: Runner, args: readonly string[]): Promise<string | undefined> => {
  const r = await run(["git", ...args], { preserveOutput: true });
  return r.code === 0 && r.out.endsWith("\n") ? r.out.slice(0, -1) : undefined;
};

const githubRepo = (url: string): string | undefined => {
  if (/\s/.test(url)) return undefined;
  for (const form of GITHUB_ORIGINS) {
    const [, owner, name] = form.exec(url) ?? [];
    if (owner && name && name !== "." && name !== "..") return `github.com/${owner}/${name}`;
  }
  return undefined;
};

const mergedAtHead = async (run: Runner, wt: string, head: string): Promise<boolean> => {
  const branch = await gitLine(run, ["-C", wt, "symbolic-ref", "--quiet", "--short", "HEAD"]);
  const origin = await gitLine(run, ["-C", wt, "remote", "get-url", "origin"]);
  const repo = origin === undefined ? undefined : githubRepo(origin);
  if (!branch || /\s/.test(branch) || !repo) return false;
  const prs = await run([
    "gh",
    "pr",
    "list",
    "--repo",
    repo,
    "--head",
    branch,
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

const real = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
};
const overlaps = (a: string, b: string): boolean => a === b || a.startsWith(b + sep) || b.startsWith(a + sep);

/**
 * `<archiveDir>/<lane>/manifest.json` is `{ worktrees: [{ path, bundle }] }`, the bundle a file inside that lane folder. The
 * folder must resolve under the archive root and apart from every worktree being checked and the repo's git dir, since
 * closing the lane removes those. The bundle must restore HEAD on its own, so a thin or truncated one does not count.
 */
const archivedAtHead = async (
  run: Runner,
  archiveDir: string,
  laneKey: string,
  wt: string,
  head: string,
  checked: readonly string[],
): Promise<boolean> => {
  const gitDir = await gitLine(run, ["-C", wt, "rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (!gitDir) return false;
  let dir: string;
  let entries: unknown;
  try {
    dir = realpathSync(join(archiveDir, laneKey));
    if (!dir.startsWith(realpathSync(archiveDir) + sep)) return false;
    if ([...checked, wt, gitDir].some((p) => overlaps(dir, real(p)))) return false;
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

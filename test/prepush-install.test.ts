import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

// ops/hooks/install-hooks over throwaway checkouts: what it writes, what it replaces, and what it leaves alone.
const realGit = Bun.which("git") ?? "/usr/bin/git";
const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

const git = (cwd: string, ...argv: string[]): string => {
  const r = Bun.spawnSync([realGit, ...argv], { cwd, env: gitEnv });
  if (r.exitCode !== 0) throw new Error(`git ${argv.join(" ")}: ${r.stderr}`);
  return r.stdout.toString().trim();
};
const copyOps = (repo: string) => {
  mkdirSync(join(repo, "ops", "hooks"), { recursive: true });
  for (const name of ["pre-push", "install-hooks"])
    writeFileSync(join(repo, "ops", "hooks", name), readFileSync(resolve(import.meta.dir, "../ops/hooks", name)));
};
let slug = 0;
const checkout = (): string => {
  const repo = join(mkdtempSync(join(tmpdir(), `dori-install-hooks-${++slug}-`)), "repo");
  roots.push(dirname(repo));
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  copyOps(repo);
  git(repo, "add", "-A");
  git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "hooks");
  return repo;
};
const install = (cwd: string, ...args: string[]) =>
  Bun.spawnSync(["/bin/bash", "ops/hooks/install-hooks", ...args], { cwd, env: gitEnv });
const hookPath = (repo: string) => join(repo, ".git", "hooks", "pre-push");
const guardOf = (repo: string) => readFileSync(hookPath(repo), "utf8").includes("push blocked");

test("install-hooks writes the guard into a fresh checkout", () => {
  // The checkout's own copy, so the installer's default root (its script location) is this throwaway repo.
  const repo = checkout();
  expect([install(repo).exitCode, guardOf(repo)]).toEqual([0, true]);
});

test("install-hooks from a lane worktree installs into the shared hooks dir, not a stray path", () => {
  const repo = checkout();
  const lane = join(repo, "..", "lane");
  git(repo, "worktree", "add", "-q", lane, "HEAD");
  // A worktree's .git is a file, so --git-path answers absolute: the guard lands in the one shared dir, nowhere under it.
  const stray = [...new Bun.Glob("**/pre-push").scanSync({ cwd: lane, dot: true })];
  const r = install(lane);
  expect([r.exitCode, existsSync(hookPath(repo)), ...stray]).toEqual([0, true, "ops/hooks/pre-push"]);
});

test("install-hooks replaces an earlier version of this same guard", () => {
  // The 2026-12-04 hook lived only in .git/hooks: the override test on a line, then an `exit 0`.
  const repo = checkout();
  const legacy = `#!/bin/bash\nif [ "\${DORI_ALLOW_PUSH_DURING_REVIEW:-}" = "1" ]; then\n  exit 0\nfi\n`;
  writeFileSync(hookPath(repo), legacy);
  expect([install(repo).exitCode, guardOf(repo)]).toEqual([0, true]);
});

test("install-hooks refuses to replace a hook it did not write", () => {
  const repo = checkout();
  const foreign = "#!/bin/sh\n# DORI_ALLOW_PUSH_DURING_REVIEW is handled by another tool\necho foreign\n";
  writeFileSync(hookPath(repo), foreign);
  expect([install(repo).exitCode, readFileSync(hookPath(repo), "utf8")]).toEqual([1, foreign]);
});

test("install-hooks does not mistake a foreign hook that only mentions the override variable for ours", () => {
  // The test on a line, with no if and no exit 0 after it, is not the legacy pair that follows the if line.
  const repo = checkout();
  const foreign = `#!/bin/sh\necho'able: [ "\${DORI_ALLOW_PUSH_DURING_REVIEW:-}" = "1" ] && echo\nexit 0\n`;
  writeFileSync(hookPath(repo), foreign);
  expect([install(repo).exitCode, readFileSync(hookPath(repo), "utf8") === foreign]).toEqual([1, true]);
});

test("install-hooks with several roots writes the guard into each repository", () => {
  const [first, second] = [checkout(), checkout()];
  expect([install(first, first, second).exitCode, guardOf(first), guardOf(second)]).toEqual([0, true, true]);
});

test("a foreign root does not undo an earlier root's install, and the failure is named", () => {
  const [mine, theirs] = [checkout(), checkout()];
  writeFileSync(hookPath(theirs), "#!/bin/sh\necho foreign\n");
  const r = install(mine, mine, theirs);
  expect([r.exitCode, r.stderr.toString().includes(`failed in 1 of 2 roots: ${theirs}`), guardOf(mine)]).toEqual([
    1,
    true,
    true,
  ]);
});

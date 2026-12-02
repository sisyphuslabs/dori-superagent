import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// The real ops/backup/dori-backup over a throwaway HOME: the Desktop folder stands in for ~/Desktop/아빠/omo/usage-bar,
// `git` can be swapped for one that cannot read it (macOS privacy protection), and the push goes to a local bare repo.
// dori-skill and rg are stubs, so a test run never sends a real alert or scans for real keys.
const script = resolve(import.meta.dir, "../ops/backup/dori-backup");
const realGit = Bun.which("git") ?? "/usr/bin/git";
const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const git = (cwd: string, ...argv: string[]): string => {
  const r = Bun.spawnSync([realGit, ...argv], { cwd, env: gitEnv });
  if (r.exitCode !== 0) throw new Error(`git ${argv.join(" ")}: ${r.stderr}`);
  return r.stdout.toString().trim();
};

type Box = { home: string; root: string; ub: string; dest: string; remote: string; bin: string };
function sandbox(): Box {
  const root = mkdtempSync(join(tmpdir(), "dori-backup-"));
  roots.push(root);
  const home = join(root, "home");
  const ub = join(home, "Desktop", "아빠", "omo", "usage-bar");
  const bin = join(root, "bin");
  for (const d of [join(home, ".local", "bin"), ub, bin]) mkdirSync(d, { recursive: true });
  writeFileSync(join(ub, "Package.swift"), "// swift-tools-version:6.0\n");
  mkdirSync(join(ub, "Sources"));
  writeFileSync(join(ub, "Sources", "Usage.swift"), "// usage\n");
  git(ub, "init", "-q", "-b", "main");
  git(ub, "add", "-A");
  git(ub, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "t");
  const remote = join(root, "remote.git");
  git(root, "init", "-q", "--bare", "-b", "main", remote);
  writeFileSync(
    join(root, "gitconfig"),
    `[url "${remote}"]\n\tinsteadOf = https://github.com/vpffl5854-alt/dori-backup.git\n`,
  );
  const tools: Record<string, string> = {
    [join(home, ".local", "bin", "dori-skill")]: `#!/bin/sh\necho "$*" >> "${join(root, "notify.log")}"\n`,
    [join(bin, "rg")]: "#!/bin/sh\nexit 1\n",
  };
  for (const [path, body] of Object.entries(tools)) {
    writeFileSync(path, body);
    chmodSync(path, 0o755);
  }
  return { home, root, ub, dest: join(root, "dest"), remote, bin };
}

// `git -C usage-bar ...` answers like macOS privacy protection does when the Desktop folder is off limits.
const unreadableDesktop = (box: Box) => {
  writeFileSync(
    join(box.bin, "git"),
    [
      "#!/bin/sh",
      'case "$*" in *usage-bar*) echo "fatal: Unable to read current working directory: Operation not permitted" >&2; exit 128;; esac',
      `exec ${realGit} "$@"`,
      "",
    ].join("\n"),
  );
  chmodSync(join(box.bin, "git"), 0o755);
};

// The real denial hides the whole folder, so even `ls -d` answers "Operation not permitted" and `[ -d ]` is false.
const hideDesktop = (box: Box) => {
  writeFileSync(
    join(box.bin, "ls"),
    [
      "#!/bin/sh",
      'for a in "$@"; do case "$a" in *Desktop/아빠/omo/usage-bar) echo "ls: $a: Operation not permitted" >&2; exit 1;; esac; done',
      'exec /bin/ls "$@"',
      "",
    ].join("\n"),
  );
  chmodSync(join(box.bin, "ls"), 0o755);
};

const run = (box: Box) =>
  Bun.spawnSync(["/bin/bash", script], {
    cwd: box.home,
    env: {
      ...process.env,
      HOME: box.home,
      PATH: `${box.bin}:/usr/bin:/bin`,
      DORI_BACKUP_DIR: box.dest,
      GIT_CONFIG_GLOBAL: join(box.root, "gitconfig"),
      GIT_CONFIG_NOSYSTEM: "1",
    },
  });
const pushed = (box: Box) => {
  const r = Bun.spawnSync([realGit, "-C", box.remote, "rev-list", "--count", "main"], { env: gitEnv });
  return r.exitCode === 0 ? r.stdout.toString().trim() : "0";
};
const kept = (box: Box) => readFileSync(join(box.dest, "usage-bar", "Sources", "Usage.swift"), "utf8");

test("a readable usage-bar is backed up and pushed", () => {
  const box = sandbox();
  const out = run(box).stdout.toString();
  expect(out).toContain("BACKUP_PUSHED");
  expect(readdirSync(join(box.dest, "usage-bar", "Sources"))).toEqual(["Usage.swift"]);
  expect(pushed(box)).toBe("1");
});

// 2026-11-30 03:30: privacy protection denied the Desktop folder, `git -C usage-bar ls-files` died with
// "fatal: Unable to read current working directory: Operation not permitted", the resulting empty list wiped
// usage-bar from the backup and the run still logged BACKUP_PUSHED. It must keep yesterday's copy and carry on
// with the rest instead of pushing an empty usage-bar (2026-12-02: skip the folder, not the whole backup).
test("an unreadable usage-bar is skipped and yesterday's copy kept, the rest still backs up", () => {
  const box = sandbox();
  expect(run(box).stdout.toString()).toContain("BACKUP_PUSHED");
  mkdirSync(join(box.home, ".dori-superagent"), { recursive: true });
  writeFileSync(join(box.home, ".dori-superagent", "decisions.md"), "# 결정\n");
  unreadableDesktop(box);
  const r = run(box);
  const out = r.stdout.toString();
  expect(r.exitCode).toBe(0);
  expect(out).toContain("BACKUP_SKIPPED usage-bar 목록을 뜰 수 없어요");
  expect(out).toContain("BACKUP_PUSHED");
  expect(out).toContain("BACKUP_PARTIAL 1 folder(s) skipped");
  expect(kept(box)).toBe("// usage\n");
  expect(pushed(box)).toBe("2");
  expect(readFileSync(join(box.dest, "dori-home", "decisions.md"), "utf8")).toBe("# 결정\n");
  expect(readFileSync(join(box.root, "notify.log"), "utf8")).toContain("--level now");
  expect(readFileSync(join(box.root, "notify.log"), "utf8")).toContain("건너뛰었어요");
});

test("a usage-bar whose git index is empty stops the backup too", () => {
  const box = sandbox();
  expect(run(box).stdout.toString()).toContain("BACKUP_PUSHED");
  git(box.ub, "rm", "-rq", "--cached", ".");
  const r = run(box);
  expect(r.exitCode).not.toBe(0);
  expect(r.stdout.toString()).toContain("BACKUP_STOPPED usage-bar 에 git 에 기록된 파일이 없어요");
  expect(kept(box)).toBe("// usage\n");
  expect(pushed(box)).toBe("1");
});

// The denial that actually happened hides the whole folder, so even `[ -d "$UB/.git" ]` answers no. It must skip that
// folder and still push everything else, rather than lose the day's backup over one unreadable folder.
test("a Desktop folder that cannot even be listed is skipped and the rest still backs up", () => {
  const box = sandbox();
  hideDesktop(box);
  const r = run(box);
  const out = r.stdout.toString();
  expect(r.exitCode).toBe(0);
  expect(out).toContain("BACKUP_SKIPPED usage-bar 를 읽을 수 없어요");
  expect(out).toContain("BACKUP_PUSHED");
  expect(pushed(box)).toBe("1");
  expect(readFileSync(join(box.root, "notify.log"), "utf8")).toContain("--level now");
});

// With the folder denied the restored copy matches yesterday's byte for byte, so there is nothing to push: the point is
// that it is kept rather than wiped, not that a commit happens.
test("a Desktop folder that cannot even be listed keeps yesterday's usage-bar", () => {
  const box = sandbox();
  expect(run(box).stdout.toString()).toContain("BACKUP_PUSHED");
  hideDesktop(box);
  const r = run(box);
  expect(r.exitCode).toBe(0);
  expect(r.stdout.toString()).toContain("BACKUP_SKIPPED usage-bar 를 읽을 수 없어요");
  expect(kept(box)).toBe("// usage\n");
  expect(pushed(box)).toBe("1");
});

test("a usage-bar the owner deleted is dropped from the backup, not mistaken for a denial", () => {
  const box = sandbox();
  expect(run(box).stdout.toString()).toContain("BACKUP_PUSHED");
  rmSync(box.ub, { recursive: true });
  expect(run(box).stdout.toString()).toContain("BACKUP_PUSHED");
  expect(existsSync(join(box.dest, "usage-bar"))).toBe(false);
  expect(pushed(box)).toBe("2");
});

test("a folder that is not a git repository is left alone on a first backup", () => {
  const box = sandbox();
  rmSync(join(box.ub, ".git"), { recursive: true });
  expect(run(box).stdout.toString()).toContain("BACKUP_PUSHED");
  expect(existsSync(join(box.dest, "usage-bar"))).toBe(false);
});

// Without .git the folder is there but unlistable: yesterday's copy is the only copy left, so keep it and say why.
test("losing usage-bar's git repository later keeps the copy already backed up", () => {
  const box = sandbox();
  expect(run(box).stdout.toString()).toContain("BACKUP_PUSHED");
  rmSync(join(box.ub, ".git"), { recursive: true });
  const r = run(box);
  expect(r.exitCode).not.toBe(0);
  expect(r.stdout.toString()).toContain("BACKUP_STOPPED usage-bar 가 git 저장소가 아니게 되어");
  expect(kept(box)).toBe("// usage\n");
  expect(pushed(box)).toBe("1");
});

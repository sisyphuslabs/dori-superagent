import { afterEach, expect, test } from "bun:test";
import { BOOLEAN_FLAGS } from "../src/cli-args.ts";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

// The real ops/hooks/pre-push against a stub `ps` and a stub `bun` on PATH, so each launch shape is exercised without a
// real review, and in a throwaway checkout, so its ps-warning cache never lands in this repository's .git.
const hook = resolve(import.meta.dir, "../ops/hooks/pre-push");
const opsHooks = resolve(import.meta.dir, "../ops/hooks");
const realGit = Bun.which("git") ?? "/usr/bin/git";
const { DORI_ALLOW_PUSH_DURING_REVIEW: _o, GIT_DIR: _g, GIT_WORK_TREE: _w, ...cleanEnv } = process.env;
const gitEnv = { ...cleanEnv, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const roots: string[] = [];
const SKIPPED = "skipped: this platform's ps cannot read the process table; the stub ps cases ran";
const shell = "/usr/bin:/bin";
const afterEachDir = () => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
};
const binDir = (prefix: string): string => {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  mkdirSync(join(root, "bin"));
  return join(root, "bin");
};
const put = (bin: string, name: string, script: string): string => {
  writeFileSync(join(bin, name), script);
  chmodSync(join(bin, name), 0o755);
  return bin;
};

/** A bin dir whose `ps` prints `line` and exits `exitCode`, or records the line it is handed to `record`. */
function psStub(line: string, exitCode = 0, record = ""): string {
  const bin = binDir("dori-prepush-");
  // The line is read from a file, so `$`, backticks and backslashes reach the hook byte for byte.
  writeFileSync(join(dirname(bin), "ps.txt"), `${line}\n`);
  const body = record
    ? `printf '%s\\n' "$0 $*" > '${record}'\n`
    : `cat '${join(dirname(bin), "ps.txt")}'\nexit ${exitCode}\n`;
  return put(bin, "ps", `#!/bin/sh\n${body}`);
}

/** A bin dir whose `bun` answers the hook's one -e call from `list`; empty stands for a bun that cannot import. */
function fakeBun(list = [...BOOLEAN_FLAGS].join(" ")): string {
  return put(
    binDir("dori-bun-"),
    "bun",
    `#!/bin/sh\n[ "$1" = "-e" ] || exit 1\n${list ? `echo '${list}'` : "exit 1"}\n`,
  );
}

const review = (launcher: string) => ` 4242  00:03  ${launcher} review vpffl5854-alt/dori-superagent#20`;
const anchor = (t: string) => ` 4242  00:03  bun ./bin/dori.js ${t} o/dori-superagent#20`;
// The stub bin dirs go first and /usr/bin last, so the hook's own commands (sed, date) are the system's.
const stubPath = (line: string) => [psStub(line), fakeBun(), shell].join(":");
const git = (cwd: string, ...argv: string[]): string => {
  const r = Bun.spawnSync([realGit, ...argv], { cwd, env: gitEnv });
  if (r.exitCode !== 0) throw new Error(`git ${argv.join(" ")}: ${r.stderr}`);
  return r.stdout.toString().trim();
};
const copyOps = (repo: string) => {
  mkdirSync(join(repo, "ops", "hooks"), { recursive: true });
  for (const name of ["pre-push", "install-hooks"])
    writeFileSync(join(repo, "ops", "hooks", name), readFileSync(join(opsHooks, name)));
};
let slug = 0;
const checkout = (): string => {
  const repo = join(mkdtempSync(join(tmpdir(), `dori-hooks-${++slug}-`)), "repo");
  roots.push(dirname(repo));
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  copyOps(repo);
  git(repo, "add", "-A");
  git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "hooks");
  return repo;
};
// A private copy per run, since install-hooks tests overwrite ops/hooks; "../.." holds a "src" symlink to this repo.
const hookCopy = (): string => {
  const root = mkdtempSync(join(tmpdir(), "dori-hook-bin-"));
  roots.push(root);
  mkdirSync(join(root, "ops", "hooks"), { recursive: true });
  symlinkSync(resolve(import.meta.dir, "..", "src"), join(root, "src"));
  writeFileSync(join(root, "ops", "hooks", "pre-push"), readFileSync(hook));
  return join(root, "ops", "hooks", "pre-push");
};
// inherit: a hand-typed git push hands the hook a terminal on stdin.
const run = (path: string, extra: Record<string, string> = {}) =>
  Bun.spawnSync(["/bin/bash", hookCopy()], {
    env: { ...gitEnv, ...extra, PATH: extra["PATH"] ?? path },
    cwd: checkout(),
    stdin: "inherit",
  });
const push = (line: string, extra: Record<string, string> = {}) => run(stubPath(line), extra);
const bareRun = (line: string) => run(`${psStub(line)}:${fakeBun("")}:${shell}`).exitCode;

test("a review launched through any dori entry point is blocked, and each message names its PR", () => {
  const any = [review("bun ./bin/dori.js"), review("bun /Users/jib/dori-superagent/src/cli.ts"), review("dori")];
  const blocked = (line: string) => {
    const r = push(line);
    return [line, r.exitCode, r.stderr.toString().includes("#20")];
  };
  for (const line of any) expect(blocked(line)).toEqual([line, 1, true]);
  const err = push(review("bun ./bin/dori.js")).stderr.toString();
  expect([err.includes("4242"), err.includes("00:03")]).toEqual([true, true]);
});

test("allows a push when nothing is reviewing, prose that only says review, and a quoted one", () => {
  const lines = ["  101  00:01  -zsh", " 4242  00:03  bun ./bin/dori.js report x reviewer y"];
  for (const line of lines) expect([line, push(line).exitCode, push(line).stderr.toString()]).toEqual([line, 0, ""]);
  const quoted = " 4242  00:03  git commit -m fix-review-of-src/cli.ts-in-vpffl5854-alt/dori-superagent#20";
  expect([quoted, push(quoted).exitCode]).toEqual([quoted, 0]);
});

test("allows a command that is not a review: merge on a PR, or a usage that --help stops first", () => {
  // `dori review o/r#1 --help` prints the usage and returns before any review starts (src/cli.ts), PR named or not.
  const lines = ["  101  00:01  dori review --help", " 4242  00:03  bun ./bin/dori.js --help review o/r#20"];
  for (const line of lines) expect([line, push(line).exitCode]).toEqual([line, 0]);
  expect(push(" 4242  00:03  bun ./bin/dori.js merge o/r#20").exitCode).toBe(0);
});

test("the subcommand is the first positional, and a flag the CLI calls boolean never swallows the review after it", async () => {
  // The CLI runs the first positional, so a PR before a non-review subcommand is not a review (src/cli.ts). Async
  // spawns, awaited: a synchronous spawn of the help line stalls here.
  const repo = checkout();
  const copy = hookCopy();
  const at = (t: string) =>
    Bun.spawn(["/bin/bash", copy], { env: { ...gitEnv, PATH: stubPath(anchor(t)) }, cwd: repo });
  const plain = Bun.spawn(["/bin/bash", copy], {
    env: { ...gitEnv, PATH: stubPath(anchor("o/dori-superagent#20 review")) },
    cwd: repo,
  });
  for (const flag of BOOLEAN_FLAGS) {
    // `--help` prints the usage and never reviews, so only it is let through; every other boolean flag lets the review
    // through to be blocked.
    const [bare, valued] = [at(`--${flag} review`), at(`--${flag}=yes review`)];
    await Promise.all([bare.exited, valued.exited]);
    expect([flag, bare.exitCode, valued.exitCode]).toEqual([flag, flag === "help" ? 0 : 1, 1]);
  }
  await plain.exited;
  expect(plain.exitCode).toBe(0);
});

test("every way a review is launched is blocked, and each message names its PR", () => {
  const lines = [
    anchor("--model opus review"),
    anchor("--brief X review"),
    anchor("--text=hi --model=opus review"),
    anchor("--force review"),
    anchor("review --brief"),
    anchor("review"),
    " 4242  00:03  bun run /r/src/cli.ts review o/dori-superagent#20",
    " 4242  00:03  bunx dori review o/dori-superagent#20",
    " 4242  00:03  timeout 600 dori review o/dori-superagent#20",
    " 4242  00:03  bun /Users/jib/.bun/bin/dori review o/dori-superagent#20",
    " 4242  00:03  bun /r/pr-9/jobs/#12/bin/dori.js review o/dori-superagent#20",
  ];
  // One run per line: a second Push for the same fact doubled what already crowded the 5 s default.
  const blocked = (line: string) => {
    const r = push(line);
    return [line, r.exitCode, r.stderr.toString().includes("o/dori-superagent#20")];
  };
  for (const line of lines) expect(blocked(line)).toEqual([line, 1, true]);
});

test("the push message names the PR a review names, not the first #N on the command line", () => {
  const notes = push(" 4242  00:03  bun /r/src/cli.ts review o/r#20 --note o/other#7").stderr.toString();
  expect([notes.includes("o/r#20"), notes.includes("o/other#7")]).toEqual([true, false]);
});

test("the override lets the push through and says so on stderr", () => {
  const r = push(review("bun ./bin/dori.js"), { DORI_ALLOW_PUSH_DURING_REVIEW: "1" });
  expect([r.exitCode, r.stderr.toString().includes("DORI_ALLOW_PUSH_DURING_REVIEW=1")]).toEqual([0, true]);
});

// An environment-dependent smoke test (no stub ps): a platform whose ps cannot read the table skips, named, not pass.
test("the real ps reads the process table without the failure message", () => {
  const r = run(`${fakeBun()}:${shell}`);
  if (r.stderr.toString().includes("could not read")) return console.warn(SKIPPED);
  expect(r.stderr.toString()).toBe("");
});

test("the hook hands ps its four arguments, with no terminal path or other flag added", () => {
  // A ps that reads the terminal's width from stdin (BSD), or takes the last `-ww` as a control argument (`-t` naming
  // something like `3` from a pty name), answers what it was handed, so the recorded argv is what the hook passed.
  const record = join(mkdtempSync(join(tmpdir(), "dori-argv-")), "argv.txt");
  roots.push(dirname(record));
  const bin = psStub("", 0, record);
  const r = run(`${bin}:${fakeBun()}:${shell}`);
  expect([r.exitCode, r.stderr.toString(), existsSync(record) ? readFileSync(record, "utf8").trim() : ""]).toEqual([
    0,
    "",
    `${join(bin, "ps")} -eo pid=,etime=,args= -ww`,
  ]);
});

// Git hands a hook PATH=/usr/bin:/bin, where bun (usually ~/.bun/bin) is not, so the list read from src/cli-args.ts is
// empty, and an empty list is no shorter: every flag then takes a value and `--force review o/r#1` passes. The hook says
// so and reads its own copy; the empty stub ps reports nothing reviewing. Only --help ends at the usage.
test("without bun's list the hook says its list is built in, and still blocks a review behind a boolean flag", async () => {
  expect(run(`${fakeBun("")}:${shell}`).stderr.toString()).toContain("built-in copy of the CLI boolean flags");
  const flags = [...BOOLEAN_FLAGS];
  const codes = await Promise.all(flags.map((f) => bareRun(anchor(`--${f} review`))));
  expect(flags.map((f, i) => `${f}:${codes[i]}`)).toEqual(flags.map((f) => `${f}:${f === "help" ? 0 : 1}`));
  // The built-in copy is what ran above, so a flag added to src/cli-args.ts and not to it would pass here.
  const copy = /built-in copy[^\n]*\n\s*booleans="([^"]*)"/.exec(readFileSync(hook, "utf8"))?.[1];
  expect(copy === undefined ? "no built-in copy" : copy.split(" ")).toEqual(flags);
});

test("a ps that fails is said once a day, and the override retires the record", () => {
  const repo = checkout();
  const record = join(repo, ".git", "pre-push-ps-warning");
  const copy = hookCopy();
  const run = (bin = psStub("", 1), extra: Record<string, string> = {}) =>
    Bun.spawnSync(["/bin/bash", copy], {
      cwd: repo,
      env: { ...gitEnv, ...extra, PATH: `${bin}:${fakeBun("")}:${shell}` },
    });
  const says = (r: ReturnType<typeof run>, s: string) => r.stderr.toString().includes(s);
  const quiet = "could not read the process table";
  // The record carries when it was made, so the skip expires with the failure. An override decides before ps runs, so it
  // retires the record at once; the lead's review is running while this lane tests, hence the override first.
  const over = run(psStub("", 1), { DORI_ALLOW_PUSH_DURING_REVIEW: "1" });
  expect([over.exitCode, existsSync(record), says(over, "DORI_ALLOW_PUSH_DURING_REVIEW=1")]).toEqual([0, false, true]);
  // The first failure also names the platform limit, because the cache then keeps the guard blind.
  const first = run();
  const age = Date.now() / 1000 - Number(readFileSync(record, "utf8").trim().split(/ +/)[0]);
  expect([age < 120, says(first, quiet), says(first, "cannot see a review here")]).toEqual([true, true, true]);
  // The same failure within the day stays quiet; an hour later it is said again, without the platform line.
  expect(run().stderr.toString()).toBe("");
  writeFileSync(record, `${Date.now() / 1000 - 3601}\n`);
  const later = run();
  expect([says(later, quiet), says(later, "cannot see")]).toEqual([true, false]);
  // A ps that answers again retires the record, and the next failure is a new one, said at once.
  run(shell);
  expect([existsSync(record), says(run(), quiet)]).toEqual([false, true]);
});

afterEach(afterEachDir);

import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// The real ops/host/mac-hand over a throwaway HOME with stub herdr-app and hc: every line it logs carries the time,
// so mac-hand.log shows when the 맥손 tab was found, reopened or refilled (a deploy restart can be lined up against it).
const script = resolve(import.meta.dir, "../ops/host/mac-hand");
const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

const stamp = /^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\] /;

const run = (fg?: string) => {
  const home = mkdtempSync(join(tmpdir(), "mac-hand-"));
  roots.push(home);
  const bin = join(home, ".local", "bin");
  mkdirSync(bin, { recursive: true });
  if (fg !== undefined) {
    const ls = JSON.stringify({
      spaces: [{ id: "s1", name: "슈퍼도리", tabs: [{ name: "맥손", terminals: [{ terminal: "t75" }] }] }],
    });
    writeFileSync(join(bin, "herdr-app"), `#!/bin/bash\n[ "$1" = ls ] && echo '${ls}'\nexit 0\n`);
    writeFileSync(join(bin, "hc"), `#!/bin/bash\n[ "$1" = get ] && echo '{"foreground":{"argv":["${fg}"]}}'\nexit 0\n`);
    for (const f of ["herdr-app", "hc"]) chmodSync(join(bin, f), 0o755);
  }
  const { MAC_HAND_CMD: _, ...env } = process.env;
  const r = Bun.spawnSync(["/bin/bash", script], { env: { ...env, HOME: home, LC_ALL: "C" } });
  return `${r.stdout}${r.stderr}`.split("\n").filter(Boolean);
};

test("a 맥손 tab already serving is logged with the time", () => {
  const lines = run("/Users/jib/.bun/bin/bun");
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatch(stamp);
  expect(lines[0]).toContain("t75 에 이미 맥손(serve)이 떠 있어.");
});

test("an empty 맥손 tab is refilled and both lines carry the time", () => {
  const lines = run("zsh");
  expect(lines).toHaveLength(2);
  for (const l of lines) expect(l).toMatch(stamp);
  expect(lines[0]).toContain("t75 에 맥손을 띄울게.");
});

test("another program in the 맥손 tab is left alone, and that is logged with the time", () => {
  const lines = run("vim");
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatch(stamp);
  expect(lines[0]).toContain("다른 프로그램(vim)이 돌고 있어서 건드리지 않을게.");
});

test("a missing herdr-app is reported with the time", () => {
  const lines = run();
  expect(lines[0]).toMatch(stamp);
  expect(lines[0]).toContain("herdr-app 이 없어");
});

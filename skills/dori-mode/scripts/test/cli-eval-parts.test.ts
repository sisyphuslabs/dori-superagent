/** The two shell-facing pieces of `dori eval/deploy` that a fake cannot stand in for: the reply hook and the restart rule. */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { backgroundArgv, replyInto } from "../src/cli-eval.ts";
import { applyUpstream } from "../src/cli-upstream.ts";
import type { Ran, Runner } from "../src/run.ts";
import { classifyRestart } from "../src/deploy-restart.ts";
import { run } from "../src/run.ts";
import { withState } from "./channel-fakes.ts";

test("the 맥손 reply hook writes the last argument it is handed (the answer), photo or not", () =>
  withState(async (dir) => {
    const out = join(dir, "answer.txt");
    expect((await run([...replyInto(out), "맥 작업 끝: GeekNews"])).code).toBe(0);
    expect(readFileSync(out, "utf8")).toBe("맥 작업 끝: GeekNews");
    expect((await run([...replyInto(out), "--photo", "/tmp/x.png", "사진과 답"])).code).toBe(0);
    expect(readFileSync(out, "utf8")).toBe("사진과 답");
    // The report is one argument with line breaks in it; every line lands, step list included.
    const report = "맥 작업 끝: 목표\nGeekNews\n한 일:\n1. 사파리 탭: open https://news.hada.io/ → ok\n모델: x";
    expect((await run([...replyInto(out), "--photo", "/tmp/x.png", report])).code).toBe(0);
    expect(readFileSync(out, "utf8")).toBe(report);
  }));

test("a restarted label counts; one this Mac lacks or the owner disabled is left out; anything else is stuck", () => {
  const disabled = '{\n\t"com.dori.er" => disabled\n\t"com.dori.duty" => enabled\n}';
  expect(classifyRestart("com.dori.duty", 0, 0, disabled)).toBe("restarted");
  expect(classifyRestart("com.dori.gone", 113, 113, disabled)).toBe("left-out");
  expect(classifyRestart("com.dori.er", 5, 0, disabled)).toBe("left-out");
  expect(classifyRestart("com.dori.duty", 5, 0, disabled)).toBe("stuck");
});

test("the background deploy reruns the same command without --background, keeping its other flags", () => {
  expect(backgroundArgv(["/bun", "/x/cli.ts", "deploy", "--background", "--force"])).toEqual([
    "/x/cli.ts",
    "deploy",
    "--force",
  ]);
});

test("upstream apply pushes the sync branch onto the deploy branch, then starts the deploy; a refused push stops", async () => {
  const calls: string[][] = [];
  const runner =
    (push: number): Runner =>
    async (argv) => {
      calls.push([...argv]);
      const r: Ran = { code: argv.includes("push") ? push : 0, out: "", err: "rejected" };
      return r;
    };
  expect(await applyUpstream("upstream-ab", "mine", "main", runner(0))).toContain("UPSTREAM_APPLIED");
  expect(calls[0]?.slice(-2)).toEqual(["mine", "upstream-ab:main"]);
  expect(calls[1]?.slice(-2)).toEqual(["deploy", "--background"]);
  calls.length = 0;
  expect(await applyUpstream("upstream-ab", "mine", "main", runner(1))).toContain("UPSTREAM_APPLY_FAILED");
  expect(calls).toHaveLength(1);
});

test("the 맥손 tab pattern matches every documented way it is launched, and nothing else", async () => {
  const { MAC_SERVE } = await import("../src/deploy-restart.ts");
  const re = new RegExp(MAC_SERVE);
  for (const cmd of [
    "/Users/x/.bun/bin/bun /x/src/cli.ts mac serve",
    "bun /x/bin/dori.js mac serve",
    "/Users/x/.bun/bin/bun run /x/src/cli.ts mac serve",
  ])
    expect(re.test(cmd)).toBe(true);
  expect(re.test("/Users/x/.bun/bin/bun /x/src/cli.ts mac serve --help")).toBe(false);
  expect(re.test("bun /x/src/cli.ts mac selftest")).toBe(false);
  expect(re.test("/Users/x/.local/bin/hc send t75 cd '/Users/x/.dori-superagent' && dori-skill mac serve")).toBe(false);
});

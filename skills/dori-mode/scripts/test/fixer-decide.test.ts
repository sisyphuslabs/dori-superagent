/** The morning 합치기 press against a fake gh: merge, the already-merged retry, red checks, and the deploy hand-off. */
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { decideFix, startDeploy } from "../src/cli-fixer-decide.ts";
import { type DoriConfig, defaultConfig } from "../src/config.ts";
import type { Ran, Runner } from "../src/run.ts";
import { withState } from "./channel-fakes.ts";

const ok = (out = ""): Ran => ({ code: 0, out, err: "" });

const setup = (dir: string): DoriConfig => {
  const config = {
    ...defaultConfig(dir),
    stateDir: join(dir, "state"),
    incidents: { harness: ["dori"] },
  } as DoriConfig;
  mkdirSync(join(dir, "state", "fixer"), { recursive: true });
  writeFileSync(
    join(dir, "state", "fixer", "fix-1.json"),
    JSON.stringify({ kind: "self", summary: "고침", pr: "https://github.com/o/r/pull/7" }),
  );
  return config;
};

const gh = (o: { checks?: number; merge?: number; state?: string }) => {
  const calls: string[][] = [];
  const run: Runner = async (argv) => {
    calls.push([...argv]);
    if (argv[1] === "pr" && argv[2] === "checks") return { code: o.checks ?? 0, out: "", err: "" };
    if (argv[1] === "pr" && argv[2] === "merge") return { code: o.merge ?? 0, out: "", err: "already merged" };
    if (argv[1] === "pr" && argv[2] === "view") return ok(o.state ?? "OPEN");
    return ok();
  };
  return { calls, run };
};

test("a green merge asks the caller to deploy, and does not start the deploy itself", () =>
  withState(async (dir) => {
    const g = gh({});
    const r = await decideFix(setup(dir), "fix-1", true, g.run);
    expect(r.deploy).toBe(true);
    expect(r.line).toContain("합쳤고");
    expect(g.calls.some((a) => a.includes("deploy"))).toBe(false);
  }));

test("a press again after a merge that already landed is a success, not a failure", () =>
  withState(async (dir) => {
    const r = await decideFix(setup(dir), "fix-1", true, gh({ merge: 1, state: "MERGED" }).run);
    expect(r.done).toBe(true);
    expect(r.deploy).toBe(true);
  }));

test("red checks refuse the merge and ask for no deploy", () =>
  withState(async (dir) => {
    const g = gh({ checks: 1 });
    const r = await decideFix(setup(dir), "fix-1", true, g.run);
    expect(r.done).toBe(false);
    expect(r.deploy).toBeUndefined();
    expect(g.calls.some((a) => a[2] === "merge")).toBe(false);
  }));

test("startDeploy runs this skill's deploy in the background; a launch that fails is handed to the lead", () =>
  withState(async (dir) => {
    const config = setup(dir);
    const g = gh({});
    expect(await startDeploy(config, "fix-1 합쳐짐", g.run)).toBe(true);
    expect(g.calls[0]?.slice(-2)).toEqual(["deploy", "--background"]);
    const calls: string[][] = [];
    const failing: Runner = async (argv) => {
      calls.push([...argv]);
      return argv.includes("--background") ? { code: 127, out: "", err: "no bun" } : ok();
    };
    expect(await startDeploy(config, "fix-1 합쳐짐", failing)).toBe(false);
    expect(calls[1]?.slice(0, 3)).toEqual(["dori", "send", "lead"]);
  }));

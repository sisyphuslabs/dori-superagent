import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Runner } from "../src/run.ts";
import { type Host, install, uninstall } from "../src/service/install.ts";
import { status } from "../src/service/status.ts";
import { parseServices } from "../src/service/table.ts";
import { withState } from "./fakes.ts";

const watch = { name: "w", run: ["/bin/watch"], when: "always", restartSec: 30 };
const weekly = { name: "weekly", run: ["/bin/sh"], when: { at: ["Mon 06:00"] } };
const every = { name: "tick", run: ["/bin/true"], when: { every: 60 }, alsoAtLogin: true };
const table = (...entries: object[]) => parseServices(entries);
const all = table(watch, weekly, every);

let state: ReturnType<typeof withState>;
let calls: string[];
/** Commands that start with one of these fail. */
let broken: string[];
let host: Host;
const base = () => ({ table: join(state.dir, "services.json"), home: state.dir, uid: 501, user: "d", pid: 40 });
const answer = (out = ""): { code: number; out: string; err: string } => ({ code: 0, out, err: "" });

beforeEach(() => {
  state = withState();
  calls = [];
  broken = [];
});
afterEach(() => state.done());

describe("launchd", () => {
  /** Loaded agents, and for how many more looks one that was told to go is still there. */
  let agents: Map<string, number>;
  let lingers: number;
  let printed: string;
  let processes: string;
  beforeEach(() => {
    agents = new Map();
    lingers = 0;
    processes = "40 1\n";
    printed = "\tstate = running\n\truns = 2\n\tlast exit code = (never exited)\n";
    const run: Runner = async (argv) => {
      if (argv[0] === "ps") return answer(processes);
      const [, verb, target = "", file = ""] = argv;
      if (verb !== "print") calls.push(argv.slice(1).join(" ").replaceAll(state.dir, "~"));
      if (broken.some((b) => argv.join(" ").includes(b))) return { code: 5, out: "", err: "Input/output error" };
      const label = target.split("/")[2] ?? "";
      const left = agents.get(label);
      if (verb === "bootstrap") {
        const name = file.slice(file.lastIndexOf("/") + 1, -".plist".length);
        if (agents.has(name)) return { code: 5, out: "", err: "already loaded" };
        agents.set(name, Number.POSITIVE_INFINITY);
      } else if (left === undefined) return { code: 113, out: "", err: "Could not find service" };
      else if (verb === "bootout") agents.set(label, lingers);
      else if (left === 0) {
        agents.delete(label);
        return { code: 113, out: "", err: "Could not find service" };
      } else agents.set(label, left - 1);
      return answer(printed);
    };
    const clock = { sleep: async () => {} };
    host = { ...base(), target: "launchd", dir: join(state.dir, "agents"), run, clock };
  });

  test("a second install loads nothing; a changed agent is replaced only once the old one has ended", async () => {
    expect(await install(all, host)).toEqual(["SERVICES 3 changed=3 removed=0"]);
    expect(calls).toEqual(["w", "weekly", "tick"].map((n) => `bootstrap gui/501 ~/agents/${n}.plist`));
    calls = [];
    expect(await install(all, host)).toEqual(["SERVICES 3 changed=0 removed=0"]);
    expect(calls).toEqual([]);
    lingers = 5;
    await install(table({ ...watch, restartSec: 5 }, weekly, every), host);
    expect(calls).toEqual(["bootout gui/501/w", "bootstrap gui/501 ~/agents/w.plist"]);
    lingers = 1_000;
    await expect(install(all, host)).rejects.toThrow("w.plist is still ending");
  });

  test("an agent launchd refused is loaded by the next install, and so are the ones after it", async () => {
    broken = ["weekly.plist"];
    await expect(install(all, host)).rejects.toThrow("Input/output error");
    broken = [];
    calls = [];
    await install(all, host);
    expect(calls).toEqual(["weekly", "tick"].map((n) => `bootstrap gui/501 ~/agents/${n}.plist`));
    expect([...agents.keys()].sort()).toEqual(["tick", "w", "weekly"]);
    expect(await status(all, host)).toMatchObject({ ok: true });
  });

  test("an agent of the same label from another file is left running", async () => {
    agents.set("weekly", Number.POSITIVE_INFINITY);
    await expect(install(all, host)).rejects.toThrow("gui/501/weekly is already loaded from another file");
    expect([calls, [...agents.keys()], existsSync(host.dir)]).toEqual([[], ["weekly"], false]);
  });

  test("an agent that left the table is unloaded and removed, and uninstall leaves nothing", async () => {
    await install(all, host);
    expect(await install(table(watch), host)).toEqual(["SERVICES 1 changed=0 removed=2"]);
    expect([[...agents.keys()], readdirSync(host.dir)]).toEqual([["w"], ["w.plist"]]);
    await uninstall(host);
    expect([[...agents.keys()], readdirSync(host.dir)]).toEqual([[], []]);
  });

  test("run from below an agent it would replace, it refuses and leaves the agent loaded", async () => {
    await install(all, host);
    calls = [];
    processes = "   40    30\n   30    20\n   20     1\n   99     1";
    printed = "\tstate = running\n\tpid = 20\n";
    const changed = table({ ...watch, restartSec: 5 }, weekly, every);
    await expect(install(changed, host)).rejects.toThrow("this runs inside w,");
    expect([calls, [...agents.keys()].sort()]).toEqual([[], ["tick", "w", "weekly"]]);
    printed = "\tstate = running\n\tpid = 99\n";
    expect(await install(changed, host)).toEqual(["SERVICES 3 changed=1 removed=0"]);
  });

  test("status reads the agent's state and last exit", async () => {
    expect((await status(table(watch), host)).lines).toEqual(["DOWN w not installed"]);
    await install(table(watch, weekly), host);
    printed = "\tstate = not running\n\truns = 4\n\tlast exit code = 0\n";
    expect((await status(table(watch, weekly), host)).lines).toEqual([
      "DOWN w not running exit=0 runs=4",
      "UP weekly not running exit=0 runs=4",
    ]);
    printed = "\tstate = not running\n\truns = 4\n\tlast exit code = 78\n";
    expect((await status(table(weekly), host)).lines[0]).toBe("DOWN weekly not running exit=78 runs=4");
    printed = "\tstate = not running\n\truns = 1\n\tlast terminating signal = Killed: 9\n";
    expect((await status(table(weekly), host)).lines[0]).toBe("DOWN weekly not running exit=signal Killed: 9 runs=1");
    broken = ["print"];
    await expect(status(table(weekly), host)).rejects.toThrow("launchctl print weekly: Input/output error");
  });
});

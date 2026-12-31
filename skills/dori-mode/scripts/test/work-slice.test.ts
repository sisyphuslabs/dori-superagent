import { expect, test } from "bun:test";

import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";

import type { Runner } from "../src/run.ts";
import { workPrefix } from "../src/work-slice.ts";
import { withState } from "./fakes.ts";

const setup = (answer: (call: string) => { code: number; out?: string }) => {
  const calls: string[] = [];
  const said: string[] = [];
  const run: Runner = async (argv) => {
    calls.push(argv.join(" "));
    return { out: "", err: "no bus", ...answer(argv.join(" ")) };
  };
  return { calls, said, prefix: (cgroup: string) => workPrefix(run, cgroup, (line) => said.push(line)) };
};
const lead = "0::/user.slice/user-1000.slice/user@1000.service/app.slice/herdr.server.service";

test("a command beside the lanes runs under one shared limit, and goes before the lead does", async () => {
  const { calls, said, prefix } = setup((call) => ({ code: 0, out: call.includes("choom") ? "/usr/bin/choom" : "" }));
  const argv = (await prefix(lead)).join(" ");
  expect(argv).toStartWith("systemd-run --user --scope");
  expect(argv).toContain(" --slice=dori-work.slice ");
  expect(argv).toEndWith(" -- choom -n 500 --");
  expect(calls.at(-1)).toBe("systemctl --user set-property dori-work.slice MemoryMax=10% MemorySwapMax=0");
  expect(said).toEqual([]);
});

test("a command a limit holds already stays where it is: in a lane, or in a service that ends with it", async () => {
  const { calls, prefix } = setup(() => ({ code: 0 }));
  expect(await prefix("0::/user@1000.service/dori.slice/dori-work.slice/nightly.service")).toEqual([]);
  expect(await prefix("0::/user@1000.service/dori.slice/dori-lanes.slice/dori-lanes-6b.slice/run-1.scope")).toEqual([]);
  expect(calls).toEqual([]);
});

test("without systemd it runs and says so; a limit systemd refuses stops it", async () => {
  const none = setup(() => ({ code: 127 }));
  expect(await none.prefix(lead)).toEqual([]);
  expect(none.said).toEqual(["LANE_SCOPE_WARNING systemd user scopes unavailable; running without a limit"]);
  const refused = setup((call) => ({ code: call.startsWith("systemctl") ? 1 : 0 }));
  await expect(refused.prefix(lead)).rejects.toThrow("cannot limit dori-work.slice: no bus");
});

// Run in one of the two slices, the command is held already and nothing is asked.
const outside =
  process.platform === "linux" && !/\/dori-(?:lanes|work)\.slice\//.test(readFileSync("/proc/self/cgroup", "utf8"));
// A docker or CI machine has no user manager, so the two programs are stand-ins that write down what they were asked.
test.if(outside)("dori heavy uses it only with lane limits, and never for the work of a lane", async () => {
  const state = withState();
  try {
    const log = join(state.dir, "log");
    const program = (name: string, body: string): void => {
      writeFileSync(join(state.dir, name), `#!/bin/sh\necho "${name} $*" >> ${log}\n${body}\n`);
      chmodSync(join(state.dir, name), 0o755);
    };
    program("systemd-run", 'while [ "$1" != "--" ]; do shift; done; shift; exec "$@"');
    program("systemctl", "");
    const lane = { key: "one", sessionRef: { runtime: "hc", id: "t7" }, openedAt: new Date(0).toISOString() };
    const heavy = async (config: object, env: Record<string, string> = {}): Promise<string> => {
      writeFileSync(log, "");
      writeFileSync(join(state.dir, "config.json"), JSON.stringify({ stateDir: state.dir, runtime: "hc", ...config }));
      const child = Bun.spawn(
        [process.execPath, join(import.meta.dir, "../src/cli.ts"), "heavy", "job", "--", "echo", "it ran"],
        {
          env: {
            HOME: state.dir,
            PATH: [state.dir, process.env["PATH"]].join(delimiter),
            DORI_CONFIG: join(state.dir, "config.json"),
            DORI_TELEMETRY: "0",
            ...env,
          },
          stderr: "ignore",
        },
      );
      expect(await new Response(child.stdout).text()).toBe("it ran\n");
      return readFileSync(log, "utf8");
    };
    const laneScope = { memoryMaxGb: 1, cpuWeight: 100 };
    expect(await heavy({})).toBe("");
    expect(await heavy({ laneScope, laneRuntime: "omo-host" })).toBe("");
    await Bun.write(join(state.dir, "lanes", "broken.json"), "{");
    expect(await heavy({ laneScope })).toMatch(/--slice=dori-work\.slice .* echo it ran\n$/);
    await Bun.write(join(state.dir, "lanes", "one.json"), JSON.stringify(lane));
    expect(await heavy({ laneScope }, { HC_TERMINAL_ID: "t7" })).toBe("");
  } finally {
    state.done();
  }
});

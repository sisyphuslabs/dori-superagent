import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Runner } from "../src/run.ts";
import { type Host, install, uninstall } from "../src/service/install.ts";
import { status } from "../src/service/status.ts";
import { parseServices } from "../src/service/table.ts";
import { withState } from "./fakes.ts";

const watch = { name: "w", run: ["/bin/watch"], when: "always", restartSec: 30 };
const weekly = { name: "weekly", run: ["/bin/sh"], when: { at: ["Mon 06:00"] } };
const every = { name: "tick", run: ["/bin/true"], when: { every: 60 }, alsoAtLogin: true };
const once = { name: "once", run: ["/bin/true"], when: "login" };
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

describe("systemd", () => {
  let show: (unit: string) => string;
  let processes: string;
  beforeEach(() => {
    show = () => "LoadState=loaded\nUnitFileState=enabled\nActiveState=active\nSubState=x\nResult=success\nNRestarts=3";
    const run: Runner = async (argv) => {
      const call = argv.join(" ");
      calls.push(call);
      if (broken.some((b) => call.startsWith(b))) return { code: 1, out: "", err: "no bus" };
      if (argv[0] === "ps") return answer(processes);
      return answer(argv[0] === "loginctl" ? "yes" : argv[2] === "show" ? show(String(argv[3])) : "");
    };
    const clock = { sleep: async () => {} };
    host = { ...base(), target: "systemd", dir: join(state.dir, "units"), run, clock };
  });
  const restarted = () => calls.filter((c) => c.includes("restart"));

  test("a second install writes nothing and restarts nothing; a changed service alone is restarted", async () => {
    expect(await install(all, host)).toEqual(["SERVICES 3 changed=5 removed=0"]);
    expect(restarted()).toEqual([
      "systemctl --user restart --no-block w.service",
      "systemctl --user restart --no-block weekly.timer",
      "systemctl --user restart --no-block tick.timer tick.service",
    ]);
    calls = [];
    expect(await install(all, host)).toEqual(["SERVICES 3 changed=0 removed=0"]);
    expect(restarted()).toEqual([]);
    await install(table({ ...watch, restartSec: 5 }, weekly, every), host);
    expect(restarted()).toEqual(["systemctl --user restart --no-block w.service"]);
  });

  test("with lane limits the services share one of their own, set before they start; what holds the lead stays out", async () => {
    const herdr = { name: "herdr", run: ["/bin/herdr"], when: "always", handsOver: true };
    const roles = { name: "roles", run: ["/bin/dori"], when: "login", keepChildren: true };
    const both = table(watch, weekly, herdr, roles);
    const inSlice = () =>
      readdirSync(host.dir).filter((f) =>
        readFileSync(join(host.dir, f), "utf8").includes("\nSlice=dori-work.slice\n"),
      );
    await install(both, host);
    expect(inSlice()).toEqual([]);
    expect(calls.join()).not.toContain("dori-work");
    calls = [];
    await install(both, { ...host, limited: true });
    expect(inSlice().sort()).toEqual(["w.service", "weekly.service"]);
    const score = (f: string) => /^OOMScoreAdjust=(\d+)$/m.exec(readFileSync(join(host.dir, f), "utf8"))?.[1];
    expect([score("weekly.service"), score("w.service"), score("herdr.service")]).toEqual([
      "600",
      undefined,
      undefined,
    ]);
    const limit = calls.indexOf("systemctl --user set-property dori-work.slice MemoryMax=10% MemorySwapMax=0");
    expect(limit).toBeGreaterThanOrEqual(0);
    expect(limit).toBeLessThan(calls.findIndex((c) => c.includes("restart")));
  });

  test("an install that failed part way is UNFINISHED, and the next one still restarts what it wrote", async () => {
    await install(table(watch), host);
    broken = ["systemctl --user daemon-reload"];
    const changed = table({ ...watch, restartSec: 5 }, once);
    await expect(install(changed, host)).rejects.toThrow("daemon-reload: no bus");
    broken = [];
    calls = [];
    expect((await status(changed, host)).lines).toContain(
      "UNFINISHED: the last dori service install failed part way; run it again",
    );
    await install(changed, host);
    expect(restarted()).toEqual([
      "systemctl --user restart --no-block w.service",
      "systemctl --user restart --no-block once.service",
    ]);
    expect(await status(changed, host)).toMatchObject({ ok: true });
  });

  test("what was applied before a failure is not restarted by the next install", async () => {
    broken = ["systemctl --user restart --no-block weekly"];
    await expect(install(all, host)).rejects.toThrow("no bus");
    broken = [];
    calls = [];
    await install(all, host);
    expect(restarted()).toEqual([
      "systemctl --user restart --no-block weekly.timer",
      "systemctl --user restart --no-block tick.timer tick.service",
    ]);
    calls = [];
    await install(all, host);
    expect(restarted()).toEqual([]);
  });

  test("a service that becomes a timed job is stopped first; one that no longer runs at login leaves the login", async () => {
    await install(table(watch, every), host);
    calls = [];
    await install(
      table({ name: "w", run: ["/bin/watch"], when: { every: 5 } }, { ...every, alsoAtLogin: false }),
      host,
    );
    expect(calls[0]).toBe("systemctl --user disable --now w.service tick.service");
    expect(restarted()).toEqual([
      "systemctl --user restart --no-block w.timer",
      "systemctl --user restart --no-block tick.timer",
    ]);
  });

  test("a service that left the table is stopped and removed; uninstall removes the rest and nothing else", async () => {
    await install(all, host);
    writeFileSync(join(host.dir, "theirs.service"), "[Service]\n");
    symlinkSync("/nowhere", join(host.dir, "dangling.service"));
    expect(await install(table(watch), host)).toEqual(["SERVICES 1 changed=0 removed=4"]);
    expect(calls).toContain("systemctl --user disable --now tick.service tick.timer weekly.service weekly.timer");
    expect(readdirSync(host.dir).sort()).toEqual(["dangling.service", "theirs.service", "w.service"]);
    expect(await uninstall(host)).toEqual(["SERVICES 0 removed=1"]);
    expect(readdirSync(host.dir).sort()).toEqual(["dangling.service", "theirs.service"]);
  });

  test("a file or a link of the same name from someone else stops the install before anything is changed", async () => {
    await install(table(weekly), host);
    writeFileSync(join(host.dir, "w.service"), "[Service]\nExecStart=/bin/theirs\n");
    symlinkSync("/nowhere", join(host.dir, "tick.timer"));
    calls = [];
    await expect(install(all, host)).rejects.toThrow(`${join(host.dir, "w.service")}, ${join(host.dir, "tick.timer")}`);
    expect([calls, existsSync(join(host.dir, "tick.service"))]).toEqual([[], false]);
    expect(readFileSync(join(host.dir, "w.service"), "utf8")).toContain("/bin/theirs");
  });

  test("another home's table on the same machine is left alone, by install, status and uninstall", async () => {
    await install(table(watch), host);
    const other: Host = { ...host, table: "/other/home--2/services.json" };
    await expect(install(table(watch), other)).rejects.toThrow("not written from /other/home--2/services.json");
    expect(await install(table(weekly), other)).toEqual(["SERVICES 1 changed=2 removed=0"]);
    expect((await status(table(weekly), other)).lines).toHaveLength(1);
    expect(await uninstall(other)).toEqual(["SERVICES 0 removed=2"]);
    expect(readdirSync(host.dir)).toEqual(["w.service"]);
  });

  test("run from inside a service it would restart or stop, it refuses before any change", async () => {
    await install(all, host);
    const inside: Host = { ...host, cgroup: "0::/user.slice/user@501.service/app.slice/w.service" };
    calls = [];
    const changed = table({ ...watch, restartSec: 5 }, weekly, every);
    await expect(install(changed, inside)).rejects.toThrow("this runs inside w,");
    await expect(uninstall(inside)).rejects.toThrow("this runs inside w,");
    expect(calls).toEqual([]);
    expect(await install(table(watch, weekly), inside)).toEqual(["SERVICES 2 changed=0 removed=2"]);
  });

  test("a failed entry that left the table leaves nothing unfinished", async () => {
    await install(table(watch), host);
    broken = ["systemctl --user restart"];
    await expect(install(table(watch, once), host)).rejects.toThrow("no bus");
    broken = [];
    await install(table(watch), host);
    expect(await status(table(watch), host)).toMatchObject({ ok: true });
  });

  test("a program that hands over is DOWN once only what it started is left", async () => {
    const herdr = table({ name: "h", run: ["/bin/herdr", "server"], when: "always", handsOver: true });
    await install(herdr, host);
    const group = "/user.slice/h.service";
    show = () => `LoadState=loaded\nUnitFileState=enabled\nActiveState=active\nMainPID=0\nControlGroup=${group}`;
    processes = `0::${group} /new/herdr-new server\n0::${group} sleep 9`;
    expect(await status(herdr, host)).toMatchObject({ ok: true });
    processes = `0::${group} sleep 9\n0::/other /bin/herdr server`;
    const { ok, lines } = await status(herdr, host);
    expect([ok, lines[0]]).toEqual([false, expect.stringContaining("DOWN h herdr is gone and only what it started")]);
  });

  test("a unit systemd could not load loses its file; one it cannot stop for another reason keeps it", async () => {
    await install(table(watch, weekly), host);
    const run = host.run;
    const why = { text: "Unit weekly.timer not loaded." };
    const refusing: Host = {
      ...host,
      run: async (argv) =>
        argv.includes("disable") && argv.includes("weekly.timer") ? { code: 1, out: "", err: why.text } : run(argv),
    };
    why.text = "Access denied";
    await expect(uninstall(refusing)).rejects.toThrow("weekly.timer: Access denied");
    expect(readdirSync(host.dir)).toContain("weekly.timer");
    why.text = "Failed to stop weekly.timer: Unit weekly.timer not loaded.";
    expect(await uninstall(refusing)).toEqual(["SERVICES 0 removed=3"]);
    expect(readdirSync(host.dir)).toEqual([]);
  });

  test("lingering off is said with the line that turns it on", async () => {
    const off: Host = { ...host, run: async (argv) => answer(argv[0] === "loginctl" ? "no" : "") };
    expect((await install(all, off)).at(-1)).toContain("sudo loginctl enable-linger d");
  });

  test("a service that is down, or was never installed, is DOWN and fails the status", async () => {
    expect(await status(table(watch), host)).toMatchObject({ ok: true });
    show = () =>
      "LoadState=loaded\nUnitFileState=enabled\nActiveState=activating\nSubState=x\nResult=success\nNRestarts=3";
    const down = await status(table(watch), host);
    expect([down.ok, down.lines[0]]).toEqual([false, expect.stringMatching(/^DOWN w activating\/x .*restarts=3/)]);
    // systemd answers for a unit it does not know as for one that ended well.
    show = () => "LoadState=not-found\nActiveState=inactive\nSubState=dead\nResult=success\nNRestarts=0";
    expect(await status(table(once), host)).toEqual({ ok: false, lines: ["DOWN once not installed"] });
    show = () =>
      "LoadState=loaded\nUnitFileState=enabled\nActiveState=inactive\nSubState=dead\nResult=success\nNRestarts=0";
    expect(await status(table(once), host)).toMatchObject({ ok: true });
    broken = ["systemctl --user show"];
    await expect(status(table(once), host)).rejects.toThrow("show once.service: no bus");
  });
});

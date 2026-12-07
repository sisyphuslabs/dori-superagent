/** restartAll against a fake launchctl and a fake 맥손 tab: what is left out, what is stuck, and when 맥손 is left alone. */
import { expect, test } from "bun:test";

import { defaultConfig } from "../src/config.ts";
import { type RestartIo, restartAll } from "../src/deploy-restart.ts";
import type { Ran } from "../src/run.ts";

const ok = (out = ""): Ran => ({ code: 0, out, err: "" });
const no = (code = 1): Ran => ({ code, out: "", err: "" });

/** A Mac: `labels` maps a service to "ok" (restarts, keeps running), "gone" (113), "off" (disabled) or "dies". */
const mac = (o: {
  keepAlive?: string;
  noPlist?: boolean;
  labels: Record<string, string>;
  tab?: "up" | "none";
  busy?: boolean;
  hand?: "ok" | "off";
  comesBack?: boolean;
  backAfterMs?: number;
  survives?: boolean;
  kickMs?: number;
}) => {
  const ran: string[][] = [];
  let tab = o.tab === "up";
  let pid = 100;
  let loopRuns = 0;
  let stale: boolean | undefined;
  let clock = 0;
  const kicks: number[] = [];
  const io: RestartIo = {
    run: async (argv) => {
      ran.push([...argv]);
      const [cmd, sub] = argv;
      const label = (argv.at(-1) ?? "").split("/").pop() ?? "";
      if (cmd === "launchctl" && sub === "print-disabled")
        return ok(`"com.dori.off" => disabled${o.hand === "off" ? '\n"com.dori.mac-hand" => disabled' : ""}`);
      if (cmd === "launchctl" && sub === "kickstart" && label === "com.dori.mac-hand") {
        kicks.push(clock);
        clock += o.kickMs ?? 0;
        if (o.comesBack !== false && clock >= (o.backAfterMs ?? 0)) {
          tab = true;
          pid++;
        }
        return ok();
      }
      if (cmd === "launchctl" && sub === "kickstart")
        return ["ok", "dies", "loops"].includes(o.labels[label] ?? "") ? ok() : no(5);
      if (cmd === "launchctl" && sub === "print" && label === "com.dori.mac-hand") return ok("state = not running");
      if (cmd === "launchctl" && sub === "print")
        return o.labels[label] === "gone"
          ? no(113)
          : o.labels[label] === "ok"
            ? ok("state = running\nruns = 3")
            : o.labels[label] === "loops"
              ? ok(`state = running\nruns = ${++loopRuns}`)
              : ok("state = not running");
      if (cmd === "plutil" && argv.includes("-lint")) return o.noPlist ? no() : ok();
      if (cmd === "plutil") return argv.includes("raw") ? ok(o.keepAlive ?? "true") : ok();
      if (cmd === "pgrep") return tab ? ok(String(pid)) : no();
      if (cmd === "pkill") {
        if (o.survives) return ok();
        tab = false;
        return ok();
      }
      return ok();
    },
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
    macWorking: () => o.busy === true,
    macStale: (s) => {
      stale = s;
    },
  };
  return { io, ran, kicks, stale: () => stale };
};

const cfg = defaultConfig("/tmp/dori-test-home");

test("a service this Mac lacks or the owner disabled is left out; one that does not stay up is stuck", async () => {
  const m = mac({
    labels: { "com.dori.a": "ok", "com.dori.gone": "gone", "com.dori.off": "off", "com.dori.dies": "dies" },
  });
  expect(await restartAll(cfg, ["com.dori.a", "com.dori.gone", "com.dori.off", "com.dori.dies"], m.io)).toEqual([
    "com.dori.dies",
  ]);
});

test("a 맥손 tab that is up is stopped and brought back on the new code", async () => {
  const m = mac({ labels: {}, tab: "up" });
  expect(await restartAll(cfg, [], m.io)).toEqual([]);
  expect(m.ran.some((a) => a[0] === "pkill")).toBe(true);
  expect(m.stale()).toBe(false);
});

test("a 맥손 tab running a job is never killed: it stays on the old code and is marked so", async () => {
  const m = mac({ labels: {}, tab: "up", busy: true });
  expect(await restartAll(cfg, [], m.io)).toEqual([]);
  expect(m.ran.some((a) => a[0] === "pkill")).toBe(false);
  expect(m.stale()).toBe(true);
});

test("a 맥손 tab that could not be brought back (mac-hand off) is not stopped at all", async () => {
  const m = mac({ labels: {}, tab: "up", hand: "off" });
  expect(await restartAll(cfg, [], m.io)).toEqual([]);
  expect(m.ran.some((a) => a[0] === "pkill")).toBe(false);
  expect(m.stale()).toBe(true);
});

test("a 맥손 tab that was stopped and does not come back is stuck", async () => {
  const m = mac({ labels: {}, tab: "up", comesBack: false });
  expect(await restartAll(cfg, [], m.io)).toEqual(["mac serve (맥손 탭: 새로 안 뜸)"]);
});

test("an old serve that outlives the stop is named as such, not as a tab that did not come back", async () => {
  const m = mac({ labels: {}, tab: "up", survives: true, comesBack: false });
  expect(await restartAll(cfg, [], m.io)).toEqual(["mac serve (맥손 탭: 옛 serve 가 안 꺼짐)"]);
  expect(m.stale()).toBe(true);
});

test("a 맥손 tab that needs a new tab (back only after 150s) still comes back: kickstart every 30s, up to 4 minutes", async () => {
  const m = mac({ labels: {}, tab: "up", backAfterMs: 150_000 });
  expect(await restartAll(cfg, [], m.io)).toEqual([]);
  expect(m.stale()).toBe(false);
  const gaps = m.kicks.slice(1).map((t, i) => t - (m.kicks[i] ?? 0));
  expect(gaps.every((g) => g === 30_000)).toBe(true);
});

test("a 맥손 tab that never comes back is given up after 4 minutes of wall-clock time, even if launchctl itself is slow to answer", async () => {
  const m = mac({ labels: {}, tab: "up", comesBack: false, kickMs: 20_000 });
  expect(await restartAll(cfg, [], m.io)).toEqual(["mac serve (맥손 탭: 새로 안 뜸)"]);
  const gaps = m.kicks.slice(1).map((t, i) => t - (m.kicks[i] ?? 0));
  expect(gaps.every((g) => g >= 30_000)).toBe(true);
  expect(m.kicks.at(-1)).toBeLessThan(240_000);
  expect(m.kicks.length).toBeLessThanOrEqual(8);
});

test("no 맥손 tab on this Mac: nothing to restart, nothing stuck", async () => {
  const m = mac({ labels: {}, tab: "none" });
  expect(await restartAll(cfg, [], m.io)).toEqual([]);
  expect(m.stale()).toBe(false);
});

test("an interval job (KeepAlive false) that ran and exited after the restart is not stuck", async () => {
  const m = mac({ labels: { "com.dori.dies": "dies" }, keepAlive: "false" });
  expect(await restartAll(cfg, ["com.dori.dies"], m.io)).toEqual([]);
});

test("a service that keeps restarting on the new code (crash loop) is stuck, not up", async () => {
  const m = mac({ labels: { "com.dori.loops": "loops" } });
  expect(await restartAll(cfg, ["com.dori.loops"], m.io)).toEqual(["com.dori.loops (계속 다시 켜짐)"]);
});

test("a service whose plist cannot be read must still be seen running", async () => {
  const m = mac({ labels: { "com.dori.dies": "dies" }, noPlist: true });
  expect(await restartAll(cfg, ["com.dori.dies"], m.io)).toEqual(["com.dori.dies"]);
});

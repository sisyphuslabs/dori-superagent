/** The service side of `dori deploy`: restart the long-running services and 맥손's tab on new code, and install packages. */
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DoriConfig } from "./config.ts";
import { macDir } from "./mac-jobs.ts";
import { run } from "./run.ts";

/** One label after `kickstart -k`: restarted, left out (this Mac lacks it or the owner disabled it), or stuck. */
export const classifyRestart = (
  label: string,
  kickCode: number,
  printCode: number,
  disabledList: string,
): "restarted" | "left-out" | "stuck" => {
  if (kickCode === 0) return "restarted";
  if (printCode === 113) return "left-out";
  return new RegExp(`"${label.replace(/\./g, "\\.")}" => (true|disabled)`).test(disabledList) ? "left-out" : "stuck";
};

/** True while `mac serve` runs a job: its marker names the serving pid, and that pid is still alive. */
export const macWorking = (config: DoriConfig): boolean => {
  try {
    const pid = Number(readFileSync(macDir(config, "working"), "utf8").split(" ")[0]);
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/**
 * How the 맥손 tab is found, however it was launched: `dori-skill mac serve` and `dori mac serve` both exec into
 * `bun …/cli.ts mac serve` / `bun …/dori.js mac serve`. Only a bun process counts, so the `hc send <t> "… mac serve"`
 * that mac-hand runs for a moment is never taken for a serve that came back.
 */
export const MAC_SERVE = "^([^ ]*/)?bun .* mac serve$";
const MAC_WAIT_MS = 240_000;
const MAC_KICK_MS = 30_000;
const MAC_POLL_MS = 5_000;

/** What restarting touches, injectable so the tests drive it without launchctl or a real 맥손 tab. */
export type RestartIo = {
  readonly run: typeof run;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
  readonly macWorking: () => boolean;
  /** Marks the 맥손 tab as still on the old code (or clears the mark), so 맥손 머리 skips instead of testing old code. */
  readonly macStale: (stale: boolean) => void;
};

/** Where the "맥손 tab was not restarted on the new code" mark lives; `macBlocked` reads it. */
export const macStalePath = (config: DoriConfig): string => macDir(config, "stale");

const realIo = (config: DoriConfig): RestartIo => ({
  run,
  sleep: (ms) => Bun.sleep(ms),
  now: () => Date.now(),
  macWorking: () => macWorking(config),
  macStale: (stale) =>
    stale
      ? writeFileSync(macStalePath(config), new Date().toISOString())
      : rmSync(macStalePath(config), { force: true }),
});

/**
 * Restarts each service and checks it is running again; one this Mac does not have (launchctl 113) or the owner turned
 * off is left out, not counted as failed. A service the gate restarted that is not up afterwards is a failure.
 */
export const restartAll = async (
  config: DoriConfig,
  labels: readonly string[],
  io: RestartIo = realIo(config),
  /** Filled with the labels left out (missing on this Mac or turned off), so the owner sees them too. */
  leftOut: string[] = [],
): Promise<string[]> => {
  const uid = process.getuid?.() ?? 501;
  const stuck: string[] = [];
  const restarted: string[] = [];
  const disabled = (await io.run(["launchctl", "print-disabled", `gui/${uid}`], { timeoutMs: 10_000 })).out;
  for (const label of labels) {
    const target = `gui/${uid}/${label}`;
    const k = await io.run(["launchctl", "kickstart", "-k", target], { timeoutMs: 30_000 });
    const printed = k.code === 0 ? 0 : (await io.run(["launchctl", "print", target], { timeoutMs: 10_000 })).code;
    const kind = classifyRestart(label, k.code, printed, disabled);
    if (kind === "restarted") restarted.push(label);
    if (kind === "stuck") stuck.push(label);
    if (kind === "left-out") leftOut.push(label);
  }
  await restartMac(io, uid, disabled, stuck);
  await io.sleep(5_000);
  // Only a job launchd keeps alive must be running now; an interval job that ran and exited is fine.
  for (const label of restarted) {
    const plist = join(process.env["HOME"] ?? "", "Library/LaunchAgents", `${label}.plist`);
    // KeepAlive true, or a dict of conditions, means launchd keeps it running; false or absent means it may exit.
    const raw = await io.run(["plutil", "-extract", "KeepAlive", "raw", "-o", "-", plist], { timeoutMs: 10_000 });
    // Exempt only a job whose plist says KeepAlive false (or none); an unreadable plist must still prove it runs.
    const readable = (await io.run(["plutil", "-lint", plist], { timeoutMs: 10_000 })).code === 0;
    const xml = async () =>
      (await io.run(["plutil", "-extract", "KeepAlive", "xml1", "-o", "-", plist], { timeoutMs: 10_000 })).code === 0;
    const kept = !readable || (raw.code === 0 ? raw.out.trim() === "true" : await xml());
    if (!kept) continue;
    // Running now, and not crash-looping on the new code: launchd's run count must not climb over ten seconds.
    const runs = async () => {
      const p = await io.run(["launchctl", "print", `gui/${uid}/${label}`], { timeoutMs: 10_000 });
      return { up: p.code === 0 && /state = running/.test(p.out), n: Number(/\bruns = (\d+)/.exec(p.out)?.[1] ?? 0) };
    };
    const first = await runs();
    if (!first.up) {
      stuck.push(label);
      continue;
    }
    await io.sleep(10_000);
    const later = await runs();
    if (!later.up || later.n > first.n) stuck.push(`${label} (계속 다시 켜짐)`);
  }
  return stuck;
};

/**
 * 맥손's queue runs in a terminal tab (`mac serve`), not launchd. A job it is running is waited for (up to 10 minutes)
 * and never killed; a tab that cannot be brought back (com.dori.mac-hand missing or off) is not stopped at all. Either
 * way the tab is marked as still on the old code, so 맥손 머리 skips rather than passing on old code.
 */
const restartMac = async (io: RestartIo, uid: number, disabled: string, stuck: string[]): Promise<void> => {
  const pattern = MAC_SERVE;
  const up = async () => (await io.run(["pgrep", "-f", pattern], { timeoutMs: 10_000 })).code === 0;
  if (!(await up())) return io.macStale(false);
  const hand = await io.run(["launchctl", "print", `gui/${uid}/com.dori.mac-hand`], { timeoutMs: 10_000 });
  if (hand.code !== 0 || /"com\.dori\.mac-hand" => (true|disabled)/.test(disabled)) return io.macStale(true);
  for (let i = 0; i < 120 && io.macWorking(); i++) await io.sleep(5_000);
  if (io.macWorking()) return io.macStale(true);
  // Fresh means the old pid is gone and another one serves: an old process that outlived the stop is not a restart.
  const pids = async () =>
    (await io.run(["pgrep", "-f", pattern], { timeoutMs: 10_000 })).out.split("\n").filter(Boolean);
  const old = new Set(await pids());
  await io.run(["pkill", "-f", pattern], { timeoutMs: 10_000 });
  for (let i = 0; i < 20 && (await pids()).some((p) => old.has(p)); i++) await io.sleep(500);
  // mac-hand may first have to open Herdr or a new tab: wait up to MAC_WAIT_MS of wall-clock time (a kickstart runs the
  // script, which can itself take a while), kickstarting again once MAC_KICK_MS has passed since the last one.
  const start = io.now();
  let kicked = Number.NEGATIVE_INFINITY;
  while (io.now() - start < MAC_WAIT_MS) {
    if (io.now() - kicked >= MAC_KICK_MS) {
      kicked = io.now();
      await io.run(["launchctl", "kickstart", `gui/${uid}/com.dori.mac-hand`], { timeoutMs: MAC_KICK_MS });
    }
    await io.sleep(MAC_POLL_MS);
    const now = await pids();
    if (now.length && !now.some((p) => old.has(p))) return io.macStale(false);
  }
  io.macStale(true);
  const survived = (await pids()).some((p) => old.has(p));
  stuck.push(`mac serve (맥손 탭: ${survived ? "옛 serve 가 안 꺼짐" : "새로 안 뜸"})`);
};

/** `bun install` in the live checkout and the skill, as the upstream sync does after a merge. */
export const installIn = async (live: string): Promise<string | undefined> => {
  for (const cwd of [live, join(live, "skills/dori-mode/scripts")]) {
    const r = await run(["bun", "install", "--frozen-lockfile"], { cwd, timeoutMs: 600_000 });
    if (r.code !== 0) return `${cwd}: ${(r.err || r.out).slice(-160)}`;
  }
  return undefined;
};

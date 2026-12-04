/**
 * The session log an agent writes. A pane's log is the one omo published for that pane's own process: the session log
 * says which cwd it belongs to, not which pane, so the newest file in a cwd is another lane's as soon as one opens there
 * (2026-12-04). The lead path and a bot post that called Dori both read the answer from this log, so both find it the
 * same way.
 */
import { readdirSync, readFileSync } from "node:fs";
import { uptime } from "node:os";
import { join } from "node:path";

const sessionDir = (sessionsDir: string, cwd: string): string =>
  `${sessionsDir}/--${cwd.replace(/^\//, "").replace(/\//g, "-")}--`;

const HOLDER_DIR = "session-holders";
const BOOT_SLACK_MS = 5_000;

/** This machine's boot instant, as omo stamps it into a holder record: process start minus uptime, floored to the second. */
export const thisBootAtMs = (): number => Math.floor((Date.now() - uptime() * 1000) / 1000) * 1000;

const readDir = (path: string): string[] => {
  try {
    return readdirSync(path);
  } catch {
    return [];
  }
};

/**
 * The pid a holder record names, when that record is from this boot: a record left by a process of an earlier boot
 * names a pid this boot may have handed to something else, and its session file is not the pane's.
 */
const holderPid = (path: string, boot: number): number | undefined => {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { pid?: unknown; bootAtMs?: unknown };
    if (typeof parsed.pid !== "number" || typeof parsed.bootAtMs !== "number") return undefined;
    return Math.abs(parsed.bootAtMs - boot) <= BOOT_SLACK_MS ? parsed.pid : undefined;
  } catch {
    return undefined;
  }
};

/** The one session log omo holds for one of `pids` in `cwd`, or undefined when none does or more than one does. */
export const sessionLogOfPids = (sessionsDir: string, cwd: string, pids: readonly number[]): string | undefined => {
  const dir = sessionDir(sessionsDir, cwd);
  const holders = join(dir, HOLDER_DIR);
  const boot = thisBootAtMs();
  const held = new Set<string>();
  for (const id of readDir(holders)) {
    let sessionId: string;
    try {
      sessionId = decodeURIComponent(id);
    } catch {
      continue;
    }
    for (const record of readDir(join(holders, id))) {
      const pid = holderPid(join(holders, id, record), boot);
      if (pid !== undefined && pids.includes(pid)) held.add(sessionId);
    }
  }
  if (held.size !== 1) return undefined;
  const [sessionId] = [...held];
  const name = readDir(dir).find((file) => file.endsWith(`_${sessionId}.jsonl`));
  return name === undefined ? undefined : join(dir, name);
};

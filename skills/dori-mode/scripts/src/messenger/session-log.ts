/**
 * The session log an agent writes. A pane's log is the one omo published for that pane's own process: the session log
 * says which cwd it belongs to, not which pane, so the newest file in a cwd is another lane's as soon as one opens there
 * (2026-12-04). The lead path and a bot post that called Dori both read the answer from this log, so both find it the
 * same way.
 */
import { readdirSync, readFileSync } from "node:fs";
import { uptime } from "node:os";
import { join } from "node:path";

import { sessionDirFor } from "../session-id.ts";

const HOLDER_DIR = "session-holders";
const BOOT_SLACK_MS = 5_000;

/** This machine's boot instant, as omo stamps it into a holder record: process start minus uptime, floored to the second. */
export const thisBootAtMs = (): number => Math.floor((Date.now() - uptime() * 1000) / 1000) * 1000;

<<<<<<< HEAD
/** Directories whose read already failed loudly, so a poll every 1.5s does not repeat the same line about one of them. */
const reported = new Set<string>();

/**
 * A directory's entries. A directory that is not there is the ordinary case: no session was ever held at this path.
 * Any other failure (permissions, IO) hides sessions that may exist, so it is reported once instead of reading as "no
 * holder" and leaving the room's message handed over to nothing. A transcript is never taken for an answer.
 */
const readDir = (path: string): string[] => {
  try {
    return readdirSync(path);
  } catch (e) {
    if ((e as { code?: unknown }).code !== "ENOENT" && !reported.has(path)) {
      reported.add(path);
      console.error(`session dir unreadable: ${path}: ${(e as Error).message}`);
    }
=======
/** Why a directory could not be listed, as one line for the operator's note; undefined for a directory that is not there. */
export type ListFailure = (path: string, error: string) => void;

const listDir = (path: string, onError: ListFailure | undefined): string[] => {
  try {
    return readdirSync(path);
  } catch (e) {
    // A missing directory is "nothing here"; anything else is a reason the answer could not be found, and saying only
    // "no session log" would hide it.
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") onError?.(path, (e as Error).message);
>>>>>>> 732e9dc (fix(메신저): 판 이름 못 찾았을 때 남기는 한 줄을 시험으로 고정하고, 판 찾기에서 군더더기를 걷어낸다)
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
<<<<<<< HEAD
export const sessionLogOfPids = (sessionsDir: string, cwd: string, pids: readonly number[]): string | undefined => {
=======
export const sessionLogOfPids = (
  sessionsDir: string,
  cwd: string,
  pids: readonly number[],
  onListFailure?: ListFailure,
): string | undefined => {
>>>>>>> 732e9dc (fix(메신저): 판 이름 못 찾았을 때 남기는 한 줄을 시험으로 고정하고, 판 찾기에서 군더더기를 걷어낸다)
  const dir = sessionDirFor(sessionsDir, cwd);
  const holders = join(dir, HOLDER_DIR);
  const boot = thisBootAtMs();
  const held = new Set<string>();
  for (const id of listDir(holders, onListFailure)) {
    let sessionId: string;
    try {
      sessionId = decodeURIComponent(id);
    } catch {
      continue;
    }
    for (const record of listDir(join(holders, id), onListFailure)) {
      const pid = holderPid(join(holders, id, record), boot);
      if (pid !== undefined && pids.includes(pid)) held.add(sessionId);
    }
  }
  if (held.size !== 1) return undefined;
  const [sessionId] = [...held];
  const name = listDir(dir, onListFailure).find((file) => file.endsWith(`_${sessionId}.jsonl`));
  return name === undefined ? undefined : join(dir, name);
};

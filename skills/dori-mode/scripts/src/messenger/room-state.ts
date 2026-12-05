/**
 * The reply loop's state on disk: the messages still waiting for an answer, and the log of what was posted. Each
 * messenger keeps its own file (`discord-reply-pending.json`, `telegram-reply-pending.json`), so one messenger's
 * pending list is never read and posted by another.
 */
import { appendFileSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type Pending = {
  channel: string;
  messageId: string;
  sessionPath: string;
  offset: number;
  /** The thread or topic the answer belongs in, for a messenger that threads its rooms. */
  thread?: string;
  /** The message body, carried so the lane answers from it instead of opening the session log first. */
  text?: string;
  /** Who wrote the message, shown to the pane so it knows whose words it is answering. */
  author?: string;
  /** How the message reached the room: a reply names the post it answers, a mention names who called. The lane
   * answers a reply or a mention directly, and plain room text only when it has something to add. */
  mentions?: readonly string[];
  replyToAuthor?: string;
  /** Where this message's own turn started, when the pane was idle at the hand-off: an answer before it is not this one's. */
  ownFrom?: number;
};

export const pendingPath = (stateDir: string, name = "discord"): string => join(stateDir, `${name}-reply-pending.json`);
export const logPath = (stateDir: string, name = "discord"): string => join(stateDir, `${name}-replies.log`);

export const readPending = (path: string): Pending[] => readPendingStrict(path) ?? [];

/**
 * The pending list, or undefined when the file could not be read. The reply loop rewrites this file after every batch, so
 * a read that happens mid-write can fail; a caller that treats that as "nothing pending" stops before it should.
 */
export const readPendingStrict = (path: string): Pending[] | undefined => {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return Array.isArray(parsed) ? (parsed as Pending[]) : undefined;
  } catch {
    return undefined;
  }
};

export const writePending = (path: string, pending: readonly Pending[]): void => {
  try {
    writeFileSync(path, JSON.stringify(pending, null, 1));
  } catch {}
};

export const note = (stateDir: string, line: string, name = "discord"): void => {
  try {
    appendFileSync(logPath(stateDir, name), `[${new Date().toISOString()}] ${line}\n`);
  } catch {}
};

/**
 * Drops the pending entries this run can never answer, and says so per entry. Left in, a dead entry makes `answer()` spin
 * the whole MAX_WAIT_MS on its batch, and batches run one at a time, so the owner's later questions wait behind it with no
 * log line saying why. Both receivers prune with this before starting the reply loop.
 */
export const pruneDeadPending = (stateDir: string, name: string): void => {
  const path = pendingPath(stateDir, name);
  const kept: Pending[] = [];
  for (const p of readPending(path)) {
    let size: number | undefined;
    try {
      size = statSync(p.sessionPath).size;
    } catch {
      // A log removed between the existence check and the stat is "not kept", not a crash out of the CLI.
      size = undefined;
    }
    if (p.sessionPath !== "" && size !== undefined && size >= p.offset) {
      kept.push(p);
      continue;
    }
    note(
      stateDir,
      size === undefined
        ? `dropped a pending answer for ${p.messageId}: its session log is gone`
        : `dropped a pending answer for ${p.messageId}: its session log is shorter than the entry's offset`,
      name,
    );
  }
  writePending(path, kept);
};

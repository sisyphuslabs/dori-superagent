import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { INBOX_LOCK_STALE_MS } from "./store-types.ts";

const readOrUndefined = (path: string): string | undefined => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
};

const pidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** An unreadable lock (a holder that died between create and write) is judged by the file's age. */
function lockStale(path: string, content: string, now: number, staleMs: number): boolean {
  let lock: { pid?: unknown; host?: unknown; at?: unknown; guard?: unknown } = {};
  try {
    lock = (JSON.parse(content) as typeof lock | null) ?? {};
  } catch {
    // fall through to the file's mtime
  }
  // Called only with the writer reservation. A previous guarded holder has necessarily exited or released it.
  if (lock.guard === "sqlite-v1") return true;
  // Legacy markers predate the reservation. On this host the pid decides: a live holder keeps its lock however long an operation takes, or a second holder
  // would act on state the first is still changing. The age rule is only for locks from another host or locks that can't be read.
  if (lock.host === hostname() && typeof lock.pid === "number") return !pidAlive(lock.pid);
  const at =
    typeof lock.at === "number"
      ? lock.at
      : (() => {
          try {
            return statSync(path).mtimeMs;
          } catch {
            return now;
          }
        })();
  return now - at > staleMs;
}

// Keep the sidecar inode stable. Removing it on release could split waiters across two files.
// BEGIN IMMEDIATE reserves one writer even between connections in the same process. Closing the
// connection releases that reservation, including on process death. No application data goes here.
function reserve(path: string): Database | undefined {
  const db = new Database(path + ".sqlite", { create: true });
  try {
    db.run("PRAGMA busy_timeout=0");
    db.run("BEGIN IMMEDIATE");
    return db;
  } catch (error) {
    db.close();
    if ((error as NodeJS.ErrnoException).code === "SQLITE_BUSY") return undefined;
    throw error;
  }
}

export function takeLock(path: string, now: number, staleMs: number): (() => void) | undefined {
  const db = reserve(path);
  if (!db) return undefined;
  let acquired = false;
  try {
    const seen = readOrUndefined(path);
    if (seen !== undefined) {
      if (!lockStale(path, seen, now, staleMs)) return undefined;
      rmSync(path, { force: true });
    }
    const mine = JSON.stringify({
      pid: process.pid,
      host: hostname(),
      at: now,
      guard: "sqlite-v1",
      nonce: randomUUID(),
    });
    try {
      writeFileSync(path, mine, { flag: "wx" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return undefined;
      throw error;
    }
    acquired = true;
    return () => {
      if (!acquired) return;
      acquired = false;
      try {
        if (readOrUndefined(path) === mine) rmSync(path, { force: true });
      } finally {
        db.close();
      }
    };
  } finally {
    if (!acquired) db.close();
  }
}

export function takeInboxLock(path: string, now: number): (() => void) | undefined {
  return takeLock(path, now, INBOX_LOCK_STALE_MS);
}

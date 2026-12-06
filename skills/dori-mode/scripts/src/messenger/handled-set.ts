/**
 * The ids of messages already handed to the pane, kept across passes and restarts.
 *
 * Slack's Threads view reports a reply as unread until the owner reads it in the app, so "unread" is not "new": the
 * same reply came back on every poll and was handed to the pane again each minute, and a receiver restart answered an
 * already-answered message a second time (2026-12-04). A bounded set is enough — old ids simply stop matching.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const KEEP = 2_000;

export const readHandled = (file: string): Set<string> => {
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
    return new Set(Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string") : []);
  } catch {
    // No file yet, or one from an older shape: start empty, which re-handles at worst one pass.
    return new Set();
  }
};

export const addHandled = (file: string, ids: readonly string[]): void => {
  const known = readHandled(file);
  const fresh = ids.filter((id) => !known.has(id));
  if (fresh.length === 0) return;
  const kept = [...known, ...fresh].slice(-KEEP);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(kept));
  renameSync(tmp, file);
};

/**
 * One pass's new keys. `addHandled` rewrites the whole file, so recording per message multiplied the cost of a
 * reject-heavy room (many bots) by the number of refused posts (2026-12-05, PR #19 review LOW). `take` answers whether
 * a key is new — the caller prints its line once — and `flush` writes the pass's keys in one go. A write failure goes to
 * `onFail` rather than throwing: the pass is already closing, and the keys stay for the next flush to retry.
 */
export const passKeys = (
  known: Set<string>,
): { take: (key: string) => boolean; flush: (file: string, onFail: (why: string) => void) => void } => {
  let fresh: string[] = [];
  return {
    take: (key: string): boolean => {
      if (known.has(key)) return false;
      known.add(key);
      fresh.push(key);
      return true;
    },
    flush: (file: string, onFail: (why: string) => void): void => {
      const ids = fresh;
      fresh = [];
      // A pass that recorded nothing must not touch the file at all: reading it is not free either.
      if (ids.length === 0) return;
      try {
        addHandled(file, ids);
      } catch (e) {
        // The kept-but-unwritten keys go first, so the next flush retries them ahead of anything newer: the in-memory set
        // suppresses a re-hand-over for this process only, so a restart is where a lost batch would be answered twice.
        fresh = [...ids, ...fresh];
        onFail(String((e as Error).message ?? e));
      }
    },
  };
};

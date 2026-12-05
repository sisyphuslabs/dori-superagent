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

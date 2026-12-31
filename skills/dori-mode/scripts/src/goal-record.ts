import { closeSync, openSync, readdirSync, readFileSync, readSync } from "node:fs";
import { join } from "node:path";

import { sessionDirFor, sessionFileStart } from "./session-id.ts";

// omo keeps each session's goal in <session dir>/extensions/goal/<session id>.json as { version: 1, goal: { status } },
// the record its "Pursuing goal" footer is drawn from. The footer depends on the pane's width (a narrow pane cuts it to
// "Pur..."); the record does not. A session is the lane's when it was created by this launch and its first user message
// is the launch prompt naming the lane, so another lane started in the same cwd at the same time never counts.
const CLOCK_SLACK_MS = 5_000;

type Entry = { readonly type?: unknown; readonly message?: { readonly role?: unknown; readonly content?: unknown } };

const firstUserText = (jsonl: string): string => {
  for (const line of jsonl.split("\n")) {
    let entry: Entry;
    try {
      entry = JSON.parse(line) as Entry;
    } catch {
      continue; // a blank line, or the last line while omo is still writing it
    }
    if (entry?.type !== "message" || entry.message?.role !== "user") continue;
    const content = entry.message.content;
    if (typeof content === "string") return content;
    return Array.isArray(content)
      ? content.map((part: { text?: unknown }) => (typeof part?.text === "string" ? part.text : "")).join("\n")
      : "";
  }
  return "";
};

const readText = (path: string): string | undefined => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
};

const HEAD_BYTES = 1 << 20;
/** The start of a session file, where its first message is: some grow to hundreds of megabytes. */
const readHead = (path: string): string => {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return "";
  }
  try {
    const buffer = Buffer.alloc(HEAD_BYTES);
    return buffer.toString("utf8", 0, readSync(fd, buffer, 0, HEAD_BYTES, 0));
  } finally {
    closeSync(fd);
  }
};

/** The omo session files of a folder with their ids; none when another agent runs there or omo has not written one yet. */
const sessionsIn = (dir: string): { readonly name: string; readonly id: string; readonly at: number }[] => {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names.flatMap((name) => {
    const session = sessionFileStart(name);
    return session ? [{ name, ...session }] : [];
  });
};

const namesLane = (path: string, key: string): boolean =>
  firstUserText(readHead(path)).includes(`You are the ${key} lane`);

/** Whether the session's first user message is the launch prompt of lane `key`. */
export const sessionNamesLane = (sessionsDir: string, cwd: string, id: string, key: string): boolean => {
  const dir = sessionDirFor(sessionsDir, cwd);
  const file = sessionsIn(dir).find((s) => s.id === id);
  return file !== undefined && namesLane(join(dir, file.name), key);
};

/** The newest omo session started for lane `key` in `cwd` since `since`: its first user message names the lane. */
export const laneSession = (sessionsDir: string, cwd: string, key: string, since: number): string | undefined => {
  const dir = sessionDirFor(sessionsDir, cwd);
  return sessionsIn(dir)
    .filter((s) => s.at >= since - CLOCK_SLACK_MS)
    .sort((a, b) => b.at - a.at)
    .find((s) => namesLane(join(dir, s.name), key))?.id;
};

/** True when the session's file is not in the folder of `cwd` but in another one: omo keeps a session by where it ran. */
export const sessionElsewhere = (sessionsDir: string, cwd: string, id: string): boolean => {
  if (sessionsIn(sessionDirFor(sessionsDir, cwd)).some((s) => s.id === id)) return false;
  try {
    return readdirSync(sessionsDir).some((dir) => sessionsIn(join(sessionsDir, dir)).some((s) => s.id === id));
  } catch {
    return false; // no session store at all
  }
};

const goalStatus = (sessionsDir: string, cwd: string, id: string): unknown => {
  const dir = join(sessionDirFor(sessionsDir, cwd), "extensions", "goal");
  const record = readText(join(dir, `${encodeURIComponent(id)}.json`));
  if (record === undefined) return undefined;
  try {
    return (JSON.parse(record) as { goal?: { status?: unknown } | null }).goal?.status;
  } catch {
    return undefined; // a record caught mid-write reads as no goal here; the next check reads it again
  }
};

/** True when the omo session this launch started for lane `key` in `cwd` holds an active goal. */
export const laneGoalActive = (sessionsDir: string, cwd: string, key: string, since: number): boolean => {
  const id = laneSession(sessionsDir, cwd, key, since);
  return id !== undefined && goalStatus(sessionsDir, cwd, id) === "active";
};

/** True when the goal of session `id` is paused, also where no pause got into the registry. */
export const goalPaused = (sessionsDir: string, cwd: string, id: string): boolean =>
  goalStatus(sessionsDir, cwd, id) === "paused";

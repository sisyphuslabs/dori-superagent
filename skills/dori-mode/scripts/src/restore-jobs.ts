import { readFileSync } from "node:fs";
import { join } from "node:path";

import { descendants, type Proc, sessionDirFor } from "./session-id.ts";

type Entry = { readonly persistent?: boolean; readonly runtime?: { readonly pid?: number } };

/** What omo has on record as started by this session: background commands and monitors, each with its process. */
const onRecord = (path: string): { monitors?: Entry[]; backgroundSessions?: Entry[] } => {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as { monitors?: Entry[]; backgroundSessions?: Entry[] };
  } catch (e) {
    if ((e as { code?: unknown }).code === "ENOENT") return {}; // nothing was started yet
    throw e;
  }
};

/**
 * The process of a background command, or of a monitor that is not persistent, which omo `agent` runs: omo does not
 * start it again, so it would be cut off with the omo. `table`: of every user, since a command can run as root. A persistent monitor starts again with the lane's own omo.
 */
export const jobUnder = (
  table: readonly Proc[],
  agent: number,
  at: { readonly sessionsDir: string; readonly cwd: string; readonly session: string },
): number | undefined => {
  const dir = join(sessionDirFor(at.sessionsDir, at.cwd), "extensions", "terminal");
  const { monitors = [], backgroundSessions = [] } = onRecord(join(dir, `${at.session}.json`));
  const below = new Set(descendants(table, agent).map((p) => p.pid));
  return [...backgroundSessions, ...monitors.filter((m) => m.persistent !== true)]
    .map((entry) => entry.runtime?.pid)
    .find((pid) => pid !== undefined && below.has(pid));
};

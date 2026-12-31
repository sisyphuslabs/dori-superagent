import { readFileSync } from "node:fs";
import { join } from "node:path";

import { AnswerRightError } from "./messenger/http.ts";
import type { LedgerThread } from "./messenger/thread-ledger.ts";

/** What one machine hands the next: the right itself, and how far every followed thread was read. */
export type Handover = { readonly to: string; readonly epoch: number; readonly threads: readonly LedgerThread[] };

export const CHANGED =
  "the right was changed by another command meanwhile: `dori right` on both machines says who answers now";

export const threadPlaces = (stateDir: string): LedgerThread[] => {
  const path = join(stateDir, "slack-threads.json");
  try {
    return JSON.parse(readFileSync(path, "utf8")) as LedgerThread[];
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new AnswerRightError(`cannot read ${path}: ${e instanceof Error ? e.message : String(e)}`);
  }
};

const isPlace = (t: unknown): boolean => {
  const { channel, rootTs, seenTs } = (t ?? {}) as Record<string, unknown>;
  return [channel, rootTs, seenTs].every((part) => typeof part === "string");
};

/** The file was copied by hand, so it may be missing, cut short or another one. */
export const readHandover = (path: string): Handover => {
  let got: Partial<Handover>;
  try {
    got = (JSON.parse(readFileSync(path, "utf8")) ?? {}) as Partial<Handover>;
  } catch (e) {
    throw new AnswerRightError(`cannot read the hand-over ${path}: ${e instanceof Error ? e.message : String(e)}`);
  }
  const { to, epoch, threads } = got;
  if (typeof to !== "string" || !Number.isFinite(epoch) || !Array.isArray(threads) || !threads.every(isPlace))
    throw new AnswerRightError(`${path} is not a whole hand-over file: copy it again`);
  return got as Handover;
};

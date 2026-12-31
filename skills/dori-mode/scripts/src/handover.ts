import { readFileSync } from "node:fs";
import { join } from "node:path";

import { replaceDurably } from "./durable-file.ts";
import { AnswerRightError } from "./messenger/http.ts";
import type { LedgerThread } from "./messenger/thread-ledger.ts";

/** What one machine hands the next: the right, how far every followed thread was read, and the posts printed in the last day. */
export type Handover = {
  readonly to: string;
  readonly epoch: number;
  readonly threads: readonly LedgerThread[];
  /** Channel and time of each post, and when it was printed. */
  readonly shown: Readonly<Record<string, number>>;
};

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

/** Counts up when what is handed over changes. A machine that drops a field it does not know answers posts twice. */
const FORMAT = 2;
const KEYS = { file: ["format", "to", "epoch", "read"], read: ["threads", "shown"] } as const;

/** What was read has a level of its own: the first version, which checks no number, then refuses the file as well. */
export const handoverText = ({ to, epoch, ...read }: Handover): string =>
  JSON.stringify({ format: FORMAT, to, epoch, read });

/** The file was copied by hand, so it may be missing, cut short, another one, or from another version of Dori. */
export const readHandover = (path: string): Handover => {
  let got: Record<string, unknown>;
  try {
    got = Object(JSON.parse(readFileSync(path, "utf8"))) as Record<string, unknown>;
  } catch (e) {
    throw new AnswerRightError(`cannot read the hand-over ${path}: ${e instanceof Error ? e.message : String(e)}`);
  }
  const { format, to, epoch } = got;
  if (typeof to !== "string" || !Number.isFinite(epoch))
    throw new AnswerRightError(`${path} is not a whole hand-over file: copy it again`);
  const read = Object(got["read"]) as Record<string, unknown>;
  const unknown = [
    ...Object.keys(got).filter((k) => !(KEYS.file as readonly string[]).includes(k)),
    ...Object.keys(read).filter((k) => !(KEYS.read as readonly string[]).includes(k)),
  ];
  if (format !== FORMAT || unknown.length)
    throw new AnswerRightError(
      `the hand-over ${path} is from another version of Dori (format ${String(format)}, not ${FORMAT}${unknown.length ? `; unknown: ${unknown.join(", ")}` : ""}); nothing changed here. Put the same version on both machines, run the same \`dori right give\` again on the other one, and take the new file`,
    );
  const { threads, shown } = read;
  const whole =
    Array.isArray(threads) &&
    threads.every(isPlace) &&
    typeof shown === "object" &&
    shown !== null &&
    Object.values(shown).every(Number.isFinite);
  if (!whole) throw new AnswerRightError(`${path} is not a whole hand-over file: copy it again`);
  return { to, epoch, ...read } as Handover;
};

const DAY_MS = 86_400_000;
const SHOWN = "inbound-shown.json";
const HANDED = "inbound-handed.json";
const readJson = (path: string): unknown => {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new AnswerRightError(`cannot read ${path}: ${e instanceof Error ? e.message : String(e)}`);
  }
};

type Posts = Readonly<Record<string, number>>;
const posts = (stateDir: string, file: string): Map<string, number> =>
  new Map(Object.entries((readJson(join(stateDir, file)) as Posts | undefined) ?? {}));
/** What this machine printed and when, with what the ones before it had: it goes along with the right. */
export const shownPosts = (stateDir: string): Map<string, number> => posts(stateDir, SHOWN);
/** What another machine had printed when it gave the right here. */
export const handedPosts = (stateDir: string): Map<string, number> => posts(stateDir, HANDED);

export const saveShown = (stateDir: string, shown: ReadonlyMap<string, number>, now = Date.now()): void =>
  replaceDurably(join(stateDir, SHOWN), Object.fromEntries([...shown].filter(([, at]) => at >= now - DAY_MS)));

export const readTo = (stateDir: string): Pick<Handover, "shown" | "threads"> => ({
  threads: threadPlaces(stateDir),
  shown: Object.fromEntries(shownPosts(stateDir)),
});

export const takeOver = (stateDir: string, { threads, shown }: Omit<Handover, "to" | "epoch">): void => {
  replaceDurably(join(stateDir, "slack-threads.json"), threads);
  replaceDurably(join(stateDir, HANDED), shown);
  saveShown(stateDir, new Map([...shownPosts(stateDir), ...Object.entries(shown)]));
};

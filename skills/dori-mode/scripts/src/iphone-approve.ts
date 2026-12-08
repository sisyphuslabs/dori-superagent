/**
 * The approval the iPhone hand (Derrors iphone-control, through the bridge in ~/Desktop/아빠/devin/iphone-control) waits on
 * before a pay, transfer, delete, post, message send or settings change: the hold goes to `state/iphone/pending`, 도리방 gets
 * the phone's screen (when given) and [진행]/[버리기] (`ip:go|drop:<id>`), and the listener (cli-dorichat.ts → decideIphone)
 * writes the owner's answer to `state/iphone/decided/<id>`, apart from 맥손's: only the owner's press in 도리방 answers one.
 * Only 진행 is a yes; the owner's 버리기 (printed IPHONE_DROPPED), ten minutes, 멈춰 and any failure are all a no.
 */
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, sep } from "node:path";
import type { DoriConfig } from "./config.ts";
import { isStopped, newId } from "./mac-jobs.ts";

const iphoneDir = (config: DoriConfig, ...parts: string[]): string => {
  const dir = join(config.stateDir, "iphone");
  mkdirSync(join(dir, "pending"), { recursive: true });
  mkdirSync(join(dir, "decided"), { recursive: true });
  return join(dir, ...parts);
};
export const iphonePending = (config: DoriConfig): string => iphoneDir(config, "pending");
export const iphoneDecided = (config: DoriConfig): string => iphoneDir(config, "decided");

export const iphoneCallback = (go: boolean, id: string): string => `ip:${go ? "go" : "drop"}:${id}`;
export const parseIphonePress = (data: string | undefined): { go: boolean; id: string } | undefined => {
  // Exactly newId()'s shape: the id becomes a file name, so nothing but m + base-36 gets through.
  const m = /^ip:(go|drop):(m[0-9a-z]{4,20})$/.exec(data ?? "");
  return m?.[1] && m[2] ? { go: m[1] === "go", id: m[2] } : undefined;
};

export type IphoneAsk = { readonly kind: string; readonly target: string; readonly shot?: string };
export type ApproveDeps = {
  /** One 도리방 message (with buttons when given); its message id. */
  readonly say: (text: string, markup?: unknown) => Promise<number>;
  readonly photo: (bytes: Uint8Array<ArrayBuffer>, filename: string, caption: string) => Promise<void>;
  readonly clear: (messageId: number) => Promise<void>;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly waitMs?: number;
  readonly tickMs?: number;
  /** Slack past the wait for 도리방's calls (20 s): the whole ask ends by then even when Telegram stalls. */
  readonly graceMs?: number;
  /** Set when the waiting process is told to stop (SIGTERM): the hold is withdrawn, a no. */
  readonly aborted?: () => boolean;
  /** Handed a way to take the hold back at once (a signal handler calls it before anything else can happen). */
  readonly onHold?: (drop: () => void) => void;
};

/**
 * Only a photo the hand put in its own temp folder (`$TMPDIR/dori-iphone-…/`, this user's, folder 0700 and file 0600) is deleted after sending: a path
 * anywhere else, even elsewhere in the temp folder, is not ours to remove.
 */
export const ownShot = (path: string): boolean => {
  try {
    const real = realpathSync(path);
    const parent = dirname(real);
    const mine = (p: string) => {
      const st = statSync(p);
      return st.uid === process.getuid?.() && (st.mode & 0o077) === 0;
    };
    return (
      basename(parent).startsWith("dori-iphone-") &&
      parent.startsWith(`${realpathSync(tmpdir())}${sep}`) &&
      mine(parent) &&
      mine(real)
    );
  } catch {
    return false;
  }
};

/** The phone's screen, read once and removed at once (a temp file), so it never outlives the question. */
const takeShot = (path: string | undefined): Uint8Array<ArrayBuffer> | undefined => {
  if (!path) return undefined;
  try {
    return new Uint8Array(readFileSync(path));
  } catch {
    console.log(`IPHONE_APPROVE_SHOT_UNREADABLE ${path}`);
    return undefined;
  } finally {
    if (ownShot(path)) rmSync(path, { force: true });
  }
};

export const iphoneText = (id: string, a: IphoneAsk, minutes: number): string =>
  [
    `📱 아이폰 승인 필요 (${id})`,
    `종류: ${a.kind.slice(0, 100)}`,
    `할 것: ${a.target.slice(0, 300)}${a.target.length > 300 ? "…" : ""}`,
    `[진행]을 누르면 아이폰 손이 그대로 해요. ${minutes}분 안에 안 누르면 거절돼요.`,
  ].join("\n");

const take = (path: string): string => {
  const v = readFileSync(path, "utf8").trim();
  rmSync(path, { force: true });
  if (v === "drop") console.log(`IPHONE_DROPPED ${basename(path)}`); // the owner's own no: a caller may act on it as one
  return v;
};

/** The hold is taken back; a press that claimed it first (removed it, then wrote) is waited for a moment. */
const withdraw = async (pending: string, decided: string, sleep: (ms: number) => Promise<void>, hurry: boolean) => {
  try {
    rmSync(pending);
    return undefined;
  } catch (e) {
    // A hold still on disk was not claimed by a press: it cannot be answered later as a yes, so nothing is waited for.
    if (existsSync(pending)) {
      console.log(`IPHONE_APPROVE_WITHDRAW_ERROR ${String(e).slice(0, 160)}`);
      return undefined;
    }
    for (let i = 0; i < (hurry ? 1 : 10); i++) {
      if (existsSync(decided)) return take(decided);
      await sleep(500);
    }
    return undefined;
  }
};

/** How long a hold stays good: the ten-minute wait and a minute's slack; anything older belongs to a dead waiter. */
const HOLD_MS = 660_000;
const old = (path: string, now: number): boolean => now - statSync(path).mtimeMs > HOLD_MS;

/** The process that wrote the hold is still there to act on the answer (a hold without a pid is judged by age). */
const waiterAlive = (path: string): boolean => {
  try {
    const { pid } = JSON.parse(readFileSync(path, "utf8")) as { pid?: number };
    if (typeof pid !== "number") return true;
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

/**
 * The owner's press in 도리방: the hold is claimed (removed) and the answer written for the waiter. A hold older than
 * its life, or whose writer is gone, belongs to a killed waiter: it is removed and the press is no yes ("stale").
 */
export const decideIphone = (
  config: DoriConfig,
  id: string,
  go: boolean,
  now = Date.now(),
): "decided" | "stale" | undefined => {
  const path = iphoneDir(config, "pending", `${id}.json`);
  if (!existsSync(path)) return undefined;
  const stale = old(path, now) || !waiterAlive(path);
  rmSync(path);
  if (stale) return "stale";
  writeFileSync(iphoneDir(config, "decided", id), go ? "go" : "drop");
  return "decided";
};

/**
 * Leftovers of dead waiters (holds and answers older than a hold's life) go before a new hold is made. A live waiter
 * never holds one that long (its whole ask ends by then); after a Mac sleep it may, and losing it is a no, never a yes.
 */
export const pruneIphone = (config: DoriConfig, now = Date.now()): void => {
  for (const dir of [iphonePending(config), iphoneDecided(config)])
    for (const f of readdirSync(dir))
      try {
        if (old(join(dir, f), now)) rmSync(join(dir, f), { force: true });
      } catch {
        // gone already (another waiter swept it): nothing to do
      }
};

/** A 도리방 call that has not answered by `ms` is a failure (fetch itself has no timeout). */
const within = async <T>(p: Promise<T>, ms: number): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`도리방 did not answer in ${Math.round(ms)} ms`)), Math.max(0, ms));
  });
  try {
    return await Promise.race([p, late]);
  } finally {
    clearTimeout(timer);
  }
};

/** Asks 도리방 and waits; true only when the owner pressed 진행. */
export const askIphone = async (config: DoriConfig, a: IphoneAsk, d: ApproveDeps): Promise<boolean> => {
  const shot = takeShot(a.shot);
  if (isStopped(config)) {
    console.log("IPHONE_APPROVE_STOPPED");
    return false;
  }
  const sleep = d.sleep ?? ((ms: number) => Bun.sleep(ms));
  const waitMs = d.waitMs ?? 600_000;
  const tickMs = d.tickMs ?? 2_000;
  const deadline = Date.now() + waitMs + (d.graceMs ?? 20_000);
  const left = () => deadline - Date.now();
  pruneIphone(config);
  const id = newId();
  const pending = iphoneDir(config, "pending", `${id}.json`);
  const decided = iphoneDir(config, "decided", id);
  writeFileSync(pending, JSON.stringify({ id, pid: process.pid, iphone: { kind: a.kind, target: a.target } }));
  d.onHold?.(() => rmSync(pending, { force: true }));
  let messageId: number | undefined;
  const TIMEOUT = "시간이 지나서";
  let why = TIMEOUT;
  try {
    if (shot)
      await within(
        d.photo(shot, `iphone${extname(a.shot ?? "") || ".png"}`, `📱 지금 아이폰 화면 (${id})`),
        left(),
      ).catch((e: unknown) => console.log(`IPHONE_APPROVE_PHOTO_ERROR ${String(e).slice(0, 160)}`));
    const keyboard = {
      inline_keyboard: [
        [
          { text: "진행", callback_data: iphoneCallback(true, id) },
          { text: "버리기", callback_data: iphoneCallback(false, id) },
        ],
      ],
    };
    messageId = await within(d.say(iphoneText(id, a, Math.round(waitMs / 60_000)), keyboard), left());
    console.log(`IPHONE_APPROVE_HELD ${id} ${pending}`);
    for (let t = waitMs; t > 0 && left() > 0; t -= tickMs) {
      await sleep(tickMs);
      if (isStopped(config) || d.aborted?.()) {
        why = isStopped(config) ? '"멈춰"라서' : "아이폰 손이 기다림을 그만둬서";
        break;
      }
      if (existsSync(decided)) return take(decided) === "go";
    }
  } catch (e) {
    why = "보내다 오류가 나서";
    console.log(`IPHONE_APPROVE_ERROR ${String(e).slice(0, 200)}`);
  }
  const late = await withdraw(pending, decided, sleep, d.aborted?.() === true);
  // A press that beat the timeout still counts; after 멈춰, an abort or an error nobody will act on it.
  if (late === "go" && why === TIMEOUT) return true;
  if (late) console.log(`IPHONE_APPROVE_LATE ${id} ${late} ignored`);
  if (late === "drop") return false;
  if (late === "go") why = `진행을 받았지만 ${why}`;
  if (messageId !== undefined) {
    await within(d.clear(messageId), 5_000).catch(() => undefined);
    await within(d.say(`${id}: ${why} 거절했어요. 아이폰 손은 하지 않아요`), 5_000).catch(() => undefined);
  }
  return false;
};

/**
 * 인증문자: 지브 아이폰 단축어가 도리톡 대문에 보낸 문자를 맥손이 꺼내 쓴다. 보내는 열쇠는 폰 단축어에만 있고,
 * 꺼내는 열쇠는 맥 다리와 같은 허브 열쇠(키체인 doritalk-hub-key 또는 DORITALK_HUB_KEY)다. 맥은 묻기만 하고 문자를 남기지 않는다.
 */
import type { DoriConfig } from "./config.ts";
import { dorichatBot } from "./dorichat-bot.ts";
import { run } from "./run.ts";

export const SMS_API = "https://doritalk.lsh5854.workers.dev/api";
export const HUB_KEYCHAIN = "doritalk-hub-key";
export const WAIT_MAX_MIN = 10;
export type SmsHit = { readonly t: number; readonly from: string; readonly text: string; readonly code: string | null };
export type SmsRange = { readonly since: number; readonly from?: string };

/** A fetch for the newest SMS: null = none yet; a thrown error = the door could not be asked (key, auth, network). */
export type SmsFetch = (range: SmsRange) => Promise<SmsHit | null>;
export const hasCode = (s: { readonly code: string | null } | null): boolean => Boolean(s?.code);

export const hubKey = async (lookup: (argv: string[]) => Promise<string | undefined>): Promise<string | undefined> =>
  process.env["DORITALK_HUB_KEY"]?.trim() ||
  (await lookup(["security", "find-generic-password", "-s", HUB_KEYCHAIN, "-w"]))?.trim() ||
  undefined;

/** The key and the door are read once per command; the door is asked as often as the wait needs. */
export const smsFetch =
  (init: () => Promise<{ key: string; api: string }>): SmsFetch =>
  async (r) => {
    const { key, api } = await init();
    const q = new URLSearchParams({ since: String(Math.floor(r.since)) });
    if (r.from) q.set("from", r.from);
    const res = await fetch(`${api}/hub/sms?${q}`, {
      headers: { "x-hub": key },
      signal: AbortSignal.timeout(10_000),
    });
    // The door's own words stay out: this message goes to 도리방 and into the task history.
    if (!res.ok) throw new Error(`대문 ${res.status}: 도리톡 대문이 문자를 내주지 않았어요`);
    const o = (await res.json()) as { sms?: SmsHit | null };
    return o.sms ?? null;
  };

export const keychainRun = async (argv: string[]): Promise<string | undefined> => {
  const r = await run(argv, { timeoutMs: 10_000 });
  return r.code === 0 ? r.out : undefined;
};

export const smsFetchOf = (lookup: (argv: string[]) => Promise<string | undefined> = keychainRun): SmsFetch => {
  const once = (async () => {
    const key = await hubKey(lookup);
    if (!key) throw new Error(`허브 열쇠가 없어요 (키체인 ${HUB_KEYCHAIN} 또는 DORITALK_HUB_KEY)`);
    return { key, api: process.env["DORITALK_API"] ?? SMS_API };
  })();
  return smsFetch(() => once);
};

const AGO: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000 };

export const parseSince = (v: string | undefined, now = Date.now()): number => {
  const s = (v ?? "").trim();
  if (!s) return now - 10 * 60_000;
  const ago = /^-(\d+)([mhd])$/.exec(s);
  if (ago?.[1] && ago[2]) return now - Number(ago[1]) * AGO[ago[2]]!;
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    if (n > 1e12) return n;
    if (n >= 1e9) return n * 1000;
    return now - n * 60_000;
  }
  const iso = Date.parse(s);
  if (Number.isNaN(iso))
    throw new Error("--since 는 시각(2026-12-06T10:00:00Z), 밀리초/초, 분 수, 또는 -5m 로 써 주세요");
  return iso;
};

export const waitMinutes = (v: string | undefined): number => {
  if (v === undefined) return 1;
  const n = Number(v);
  if (!v.trim() || !Number.isFinite(n) || n < 0)
    throw new Error(`--wait-min 은 0 이상 ${WAIT_MAX_MIN} 이하의 분 수여야 해요`);
  return Math.min(n, WAIT_MAX_MIN);
};

/** Key or door refused: asking again will not change it, so the owner is told, not left waiting. */
export const isAuthError = (e: unknown): boolean =>
  /허브 열쇠가 없어요|대문 (401|403)\b/.test(e instanceof Error ? e.message : String(e));

export const waitSms = async (
  fetchSms: SmsFetch,
  range: SmsRange,
  o: {
    readonly waitMs?: number;
    readonly tickMs?: number;
    readonly sleep?: (ms: number) => Promise<void>;
    readonly stopped?: () => boolean;
    readonly accept?: (hit: SmsHit | null) => boolean;
  } = {},
): Promise<SmsHit | null> => {
  const sleep = o.sleep ?? ((ms: number) => Bun.sleep(ms));
  const tick = o.tickMs && o.tickMs > 0 ? o.tickMs : 3_000;
  const accept = o.accept ?? ((h: SmsHit | null) => h !== null);
  const budget = o.waitMs && Number.isFinite(o.waitMs) && o.waitMs > 0 ? o.waitMs : 0;
  let left = budget;
  for (;;) {
    let hit: SmsHit | null = null;
    let failed = false;
    try {
      hit = await fetchSms(range);
    } catch (e) {
      if (isAuthError(e) || left <= 0) throw e;
      failed = true;
    }
    if ((!failed && accept(hit)) || left <= 0 || o.stopped?.()) return hit;
    const step = Math.min(tick, left);
    await sleep(step);
    left -= step;
  }
};

export const sayRoom =
  (config: DoriConfig) =>
  async (text: string): Promise<void> => {
    const bot = dorichatBot(config);
    if (bot?.cfg.chatId) await bot.tg.send({ chatId: bot.cfg.chatId }, text);
  };

/** What 맥손's code op needs from this Mac: the door, 도리방, the stop switch, and when the task started. */
export const smsDeps = (config: DoriConfig, since: number, stopped: () => boolean) => ({
  since,
  latest: smsFetchOf(),
  ask: sayRoom(config),
  stopped,
});

/** The stderr line: never the code itself, since the pane log keeps it. */
export const smsLine = (s: SmsHit): string =>
  `${s.code ? "번호 있음" : "번호 없음"} · ${s.from || "보낸 이 없음"} · ${new Date(s.t).toLocaleTimeString("ko-KR")}`;

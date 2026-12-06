/**
 * The live regression check: real scenarios against the running services, so a change to 디코도리, 도리톡 or 맥손 is
 * kept only when the things the owner relies on still work end to end — a question in a room gets its answer in that
 * room, and 맥손 can still open a site and read it. A scenario that cannot run here (a missing permission or key) is
 * `skip`, not `fail`: only a real failure rolls a deploy back.
 */
import type { DoriConfig } from "./config.ts";

export type EvalStatus = "pass" | "fail" | "skip";
export type EvalResult = {
  readonly name: string;
  readonly status: EvalStatus;
  readonly detail: string;
  readonly ms: number;
};

/** Everything a scenario touches outside itself, so the tests drive it with fakes and no network. */
export type EvalDeps = {
  readonly fetch: (url: string, init?: RequestInit) => Promise<Response>;
  readonly now: () => number;
  /** A number in [0, 1) that differs per run, so two checks started in the same second never ask the same sum. */
  readonly random: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly secret: (name: string) => Promise<string | undefined>;
  readonly browser: (
    op: string,
    args: Record<string, unknown>,
  ) => Promise<{ ok: boolean; data?: unknown; error?: string }>;
  /** Queues a 맥손 job and resolves with its answer text, or undefined when none came within the budget. */
  readonly macJob: (goal: string, budgetMs: number) => Promise<string | undefined>;
  /** Whether a launchd service is running (the 도리톡 bridge must be, or a question in the room reaches nobody). */
  readonly serviceUp: (label: string) => Promise<boolean>;
  /** Clears one bot's answered-post count in a channel, so the eval webhook never runs out of Dori's bot budget. */
  readonly forgetBotBudget: (channel: string, author: string) => void;
  /** Why 맥손 cannot take a job right now (stop switch on, no `mac serve` running), or undefined when it can. */
  readonly macBlocked: () => Promise<string | undefined>;
  readonly state: {
    readonly read: (name: string) => string | undefined;
    readonly write: (name: string, v: string) => void;
  };
};

export type EvalSettings = {
  readonly discordChannel: string;
  readonly discordTokenFile: string;
  readonly doritalkApi: string;
  readonly doritalkRoom: string;
  readonly doritalkBot: string;
  readonly site: string;
  readonly siteMark: string;
  /** Other names an answer may give the site ("긱뉴스" for GeekNews). */
  readonly siteAliases: readonly string[];
  /** How long a room answer may take: the lead can be mid-task, so this is minutes, not seconds. */
  readonly answerMs: number;
  readonly macMs: number;
  readonly pollMs: number;
};

type LiveEvalConfig = { readonly liveEval?: Partial<EvalSettings> };

export const evalSettings = (config: DoriConfig): EvalSettings => {
  const c = (config as LiveEvalConfig).liveEval ?? {};
  const home = process.env["HOME"] ?? "";
  return {
    discordChannel: c.discordChannel ?? "1555125672106663990",
    discordTokenFile: c.discordTokenFile ?? `${home}/.dori-superagent/secrets/discord-token`,
    doritalkApi: c.doritalkApi ?? "https://doritalk.lsh5854.workers.dev/api",
    doritalkRoom: c.doritalkRoom ?? "r_dori",
    doritalkBot: c.doritalkBot ?? "도리",
    site: c.site ?? "https://news.hada.io/",
    siteMark: c.siteMark ?? "GeekNews",
    siteAliases: c.siteAliases ?? ["긱뉴스", "hada"],
    answerMs: c.answerMs ?? 20 * 60_000,
    macMs: c.macMs ?? 6 * 60_000,
    pollMs: c.pollMs ?? 15_000,
  };
};

/** The question every room scenario asks: a sum no stale answer in the room can match by accident. */
export const question = (deps: Pick<EvalDeps, "random">): { readonly text: string; readonly answer: string } => {
  const r = deps.random();
  const a = 11 + Math.floor(r * 37);
  const b = 23 + (Math.floor(r * 37 * 41) % 41);
  return { text: `[회귀 시험] ${a} 더하기 ${b}는? 숫자만 답해.`, answer: String(a + b) };
};

/**
 * True when the answer is the number and nothing but it ("67", "답: 67", "67."): the question says "숫자만", and an
 * unrelated post that happens to contain those digits ("레인 6/7", "67번 완료") must not pass for the answer.
 */
export const saysNumber = (body: string, answer: string): boolean =>
  /^\s*(?:답(?:은|:)?\s*)?(\d+)\s*[.!]?\s*$/.exec(body)?.[1] === answer;

/** Polls `probe` until it returns a value or the budget runs out. */
export const waitFor = async <T>(
  deps: Pick<EvalDeps, "now" | "sleep">,
  budgetMs: number,
  pollMs: number,
  probe: () => Promise<T | undefined>,
): Promise<T | undefined> => {
  const end = deps.now() + budgetMs;
  for (;;) {
    const v = await probe().catch((e: unknown) => {
      // A refused key, permission or a room that is gone will not heal by waiting: stop now and say so.
      if (e instanceof Error && /HTTP 40[134]/.test(e.message)) throw e;
      return undefined;
    });
    if (v !== undefined) return v;
    if (deps.now() >= end) return undefined;
    await deps.sleep(Math.min(pollMs, Math.max(0, end - deps.now())));
  }
};

export type Scenario = (deps: EvalDeps, s: EvalSettings) => Promise<Omit<EvalResult, "name" | "ms">>;

/**
 * Runs the scenarios side by side, except those in `serial`, which share one resource (the single Safari hand) and run
 * one after another inside that side. One that throws is a `fail` with its message, never a crash of the whole check.
 */
export const runEval = async (
  deps: EvalDeps,
  s: EvalSettings,
  scenarios: Readonly<Record<string, Scenario>>,
  serial: ReadonlySet<string> = new Set(),
): Promise<EvalResult[]> => {
  const one = async ([name, sc]: [string, Scenario]): Promise<EvalResult> => {
    const started = deps.now();
    const r = await sc(deps, s).catch((e: unknown) => ({
      status: "fail" as const,
      detail: `오류: ${e instanceof Error ? e.message : String(e)}`.slice(0, 200),
    }));
    return { name, ...r, ms: deps.now() - started };
  };
  const all = Object.entries(scenarios);
  const inLine = all.filter(([n]) => serial.has(n));
  const lined = (async () => {
    const out: EvalResult[] = [];
    for (const e of inLine) out.push(await one(e));
    return out;
  })();
  const side = await Promise.all(all.filter(([n]) => !serial.has(n)).map(one));
  const byName = new Map([...side, ...(await lined)].map((r) => [r.name, r]));
  return all.map(([n]) => byName.get(n) as EvalResult);
};

export const evalLine = (r: EvalResult): string =>
  `${r.status === "pass" ? "통과" : r.status === "skip" ? "건너뜀" : "실패"} ${r.name} (${Math.round(r.ms / 1000)}초): ${r.detail}`;

/** A response body as JSON, or an error naming the status (the scenarios read 401/403/404/5xx from it). */
export const json = async <T>(r: Response): Promise<T> => {
  if (!r.ok) throw new Error(`HTTP ${r.status} ${(await r.text()).slice(0, 120)}`);
  return (await r.json()) as T;
};

/** A clock that only moves when a scenario sleeps, an in-memory state, and a fetch routed by URL: no network, no waiting. */
import type { EvalDeps, EvalSettings } from "../src/live-eval.ts";

export const SETTINGS: EvalSettings = {
  discordChannel: "C1",
  discordTokenFile: "/tok",
  doritalkApi: "https://dt/api",
  doritalkRoom: "r_dori",
  doritalkBot: "도리",
  site: "https://news.hada.io/",
  siteMark: "GeekNews",
  siteAliases: ["긱뉴스"],
  answerMs: 60_000,
  macMs: 60_000,
  pollMs: 15_000,
};

export type Route = (url: string, init?: RequestInit) => unknown;

export const reply = (body: unknown, status = 200): Response =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), { status });

export const fakeDeps = (route: Route, over: Partial<EvalDeps> = {}) => {
  let t = 1_000_000;
  const files = new Map<string, string>();
  const calls: { url: string; body?: string }[] = [];
  const deps: EvalDeps = {
    fetch: async (url, init) => {
      calls.push({ url, ...(typeof init?.body === "string" ? { body: init.body } : {}) });
      const r = route(url, init);
      return r instanceof Response ? r : reply(r);
    },
    now: () => t,
    random: () => 0.5,
    sleep: async (ms) => {
      t += ms;
    },
    secret: async () => "key",
    browser: async () => ({ ok: true, data: [] }),
    macJob: async () => undefined,
    macBlocked: async () => undefined,
    forgetBotBudget: () => undefined,
    serviceUp: async () => true,
    state: { read: (n) => files.get(n), write: (n, v) => void files.set(n, v) },
    ...over,
  };
  return { deps, calls, files };
};

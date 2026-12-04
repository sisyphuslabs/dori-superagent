/**
 * The bridge between 맥손 and 도리 손, the Safari extension in the owner's own Safari (지브 결정 2026-12-03, '나').
 * It listens on 127.0.0.1 only. The extension long-polls `/poll` and posts `/result` with the hand token built into
 * it (`secrets/browser-hand.token` -> the extension's hand-token.js; a web page cannot read an extension's files).
 * Safari drops the Origin header once the owner allows the site, so the origin cannot be the check (2026-12-03).
 * Commands come in on `/cmd` with the token in `secrets/browser-bridge.token` (0600), so only this Mac's dori drives
 * the hand.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { DoriConfig } from "./config.ts";

export const BRIDGE_PORT = 47613;
const POLL_MS = 25_000;
export const CMD_MS = 45_000;
/** A handed command with no result by then goes back to the queue for the next poll (a removed copy of the extension
 * can stay loaded in Safari until it restarts and take a command it never answers, 2026-12-03). */
const REHAND_MS = 6_000;

export type BrowserOp =
  | "tabs"
  | "open"
  | "go"
  | "snapshot"
  | "text"
  | "click"
  | "type"
  | "scroll"
  | "back"
  | "focus"
  | "focusLogin";
export type BrowserCmd = { readonly op: BrowserOp; readonly args?: Record<string, unknown> };
export type BrowserResult = { readonly ok: boolean; readonly data?: unknown; readonly error?: string };

export const tokenPath = (config: DoriConfig, name = "browser-bridge"): string =>
  join(dirname(config.stateDir), "secrets", `${name}.token`);

/** A shared token, made once (random, 0600): `browser-bridge` for commands, `browser-hand` for the extension. */
export const bridgeToken = (config: DoriConfig, name = "browser-bridge"): string => {
  const f = tokenPath(config, name);
  if (!existsSync(f)) {
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("hex"), { mode: 0o600 });
    chmodSync(f, 0o600);
  }
  return readFileSync(f, "utf8").trim();
};

/** Only the extension may poll or answer: it carries the hand token a web page cannot read. */
export const fromHand = (req: Request, handToken: string): boolean => req.headers.get("x-dori-hand") === handToken;

type Pending = { readonly id: string; readonly cmd: BrowserCmd; readonly done: (r: BrowserResult) => void };

/** The queue in the middle: commands wait for a poll, results wake the command that asked. */
export const makeBridge = (token: string, handToken: string, now = () => Date.now()) => {
  const queue: Pending[] = [];
  const waiting = new Map<string, Pending>();
  const pollers: ((p: Pending | undefined) => void)[] = [];
  let lastPoll = 0;
  /**
   * When the newest copy of the extension started: Safari can keep an older copy running after a rebuild, and two
   * copies answering in turn see different tab ids ("Tab not found", 2026-12-04). An older copy is told 410 and stops.
   */
  let newest = 0;
  const handed = (p: Pending): void => {
    waiting.set(p.id, p);
    setTimeout(() => {
      if (!waiting.delete(p.id)) return;
      give(p);
    }, REHAND_MS);
  };
  const give = (p: Pending): void => {
    const poller = pollers.shift();
    if (poller) {
      handed(p);
      poller(p);
    } else queue.push(p);
  };
  const fetch = async (req: Request): Promise<Response> => {
    const path = new URL(req.url).pathname;
    // Safari reads a response from 127.0.0.1 only when it names this request's extension origin ("Load failed"
    // otherwise); it is made per request, since two polls can be open at once.
    const hand = req.headers.get("origin") ? fromHand(req, handToken) || req.method === "OPTIONS" : false;
    const cors: Record<string, string> = hand
      ? {
          "access-control-allow-origin": req.headers.get("origin") ?? "",
          "access-control-allow-methods": "GET, POST",
          "access-control-allow-headers": "content-type, x-dori-hand",
        }
      : {};
    const json = (body: unknown, status = 200): Response =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...cors } });
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (process.env["DORI_BRIDGE_DEBUG"])
      console.log(
        `BRIDGE ${new Date().toISOString().slice(11, 19)} ${req.method} ${path} origin=${req.headers.get("origin") ?? "-"}`,
      );
    if (path === "/poll" || path === "/result") {
      if (!fromHand(req, handToken)) return json({ error: "extension only" }, 403);
      const started = Number(req.headers.get("x-dori-hand-started") ?? 0);
      if (started < newest) return json({ error: "a newer copy of 도리 손 is running" }, 410);
      newest = started;
      lastPoll = now();
      if (path === "/result") {
        const r = (await req.json()) as BrowserResult & { id?: string };
        const p = r.id ? waiting.get(r.id) : undefined;
        if (p) {
          waiting.delete(p.id);
          p.done({
            ok: r.ok,
            ...(r.data !== undefined ? { data: r.data } : {}),
            ...(r.error ? { error: r.error } : {}),
          });
        }
        return json({ ok: true });
      }
      const next = queue.shift();
      if (next) {
        handed(next);
        return json({ id: next.id, op: next.cmd.op, args: next.cmd.args ?? {} });
      }
      // A poll from a reloaded or switched-off extension is gone; it must not take a command with it.
      const p = await new Promise<Pending | undefined>((resolve) => {
        const drop = () => {
          const i = pollers.indexOf(resolve);
          if (i >= 0) pollers.splice(i, 1);
          resolve(undefined);
        };
        pollers.push(resolve);
        setTimeout(drop, POLL_MS);
        req.signal.addEventListener("abort", drop);
      });
      return p
        ? json({ id: p.id, op: p.cmd.op, args: p.cmd.args ?? {} })
        : new Response(null, { status: 204, headers: cors });
    }
    if (path === "/cmd" && req.method === "POST") {
      if (req.headers.get("x-dori-token") !== token) return json({ error: "bad token" }, 403);
      const cmd = (await req.json()) as BrowserCmd;
      const r = await new Promise<BrowserResult>((resolve) => {
        const id = crypto.randomUUID();
        give({ id, cmd, done: resolve });
        setTimeout(() => {
          const qi = queue.findIndex((q) => q.id === id);
          if (qi >= 0) queue.splice(qi, 1);
          waiting.delete(id);
          resolve({
            ok: false,
            error: lastPoll ? "the hand did not answer in time" : "도리 손 is not connected (Safari extension off?)",
          });
        }, CMD_MS);
      });
      return json(r);
    }
    if (path === "/log" && fromHand(req, handToken)) {
      if (Number(req.headers.get("x-dori-hand-started") ?? 0) < newest) return json({ ok: true });
      console.log(`BROWSER_HAND_ERROR ${new URL(req.url).searchParams.get("e") ?? ""}`);
      return json({ ok: true });
    }
    if (path === "/health") return json({ ok: true, connected: now() - lastPoll < POLL_MS + 10_000 });
    return json({ error: "not found" }, 404);
  };
  return { fetch };
};

/** One command from the CLI or 맥손's head, through the running bridge. */
export const sendCmd = async (config: DoriConfig, cmd: BrowserCmd): Promise<BrowserResult> => {
  const r = await fetch(`http://127.0.0.1:${BRIDGE_PORT}/cmd`, {
    method: "POST",
    headers: { "x-dori-token": bridgeToken(config), "content-type": "application/json" },
    body: JSON.stringify(cmd),
    signal: AbortSignal.timeout(CMD_MS + 5_000),
  });
  return (await r.json()) as BrowserResult;
};

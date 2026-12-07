/**
 * The bridge between 맥손 and 도리 손, the Safari extension in the owner's own Safari (지브 결정 2026-12-03, '나').
 * It listens on 127.0.0.1 only. The extension long-polls `/poll` and posts `/result` with the hand token built into
 * it (`secrets/browser-hand.token` -> the extension's hand-token.js; a web page cannot read an extension's files).
 * Safari drops the Origin header once the owner allows the site, so the origin cannot be the check (2026-12-03).
 * Commands come in on `/cmd` with the token in `secrets/browser-bridge.token` (0600), so only this Mac's dori drives
 * the hand.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { readSecretValue, writeSecretOnce } from "../../../../src/vault.ts";
import type { DoriConfig } from "./config.ts";

export const BRIDGE_PORT = 47613;
const POLL_MS = 25_000;
export const CMD_MS = 45_000;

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
  const stored = readSecretValue(dirname(tokenPath(config)), `${name}.token`);
  if (stored) return stored;
  const f = tokenPath(config, name);
  writeSecretOnce(f, Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("hex"));
  return readFileSync(f, "utf8").trim();
};

/** Only the extension may poll or answer: it carries the hand token a web page cannot read. */
export const fromHand = (req: Request, handToken: string): boolean => req.headers.get("x-dori-hand") === handToken;

type Pending = { readonly id: string; readonly cmd: BrowserCmd; readonly done: (r: BrowserResult) => void };

/** The queue in the middle: commands wait for a poll, results wake the command that asked. */
export const makeBridge = (token: string, handToken: string, now = () => Date.now()) => {
  const queue: Pending[] = [];
  /** Handed commands by id, with the copy of the extension that took each. */
  const waiting = new Map<string, { readonly p: Pending; readonly by: number }>();
  /** Open polls, with the copy that made each; `null` tells an older copy to stop. */
  const pollers: { readonly started: number; readonly take: (p: Pending | null | undefined) => void }[] = [];
  let lastPoll = 0;
  /**
   * When the newest copy of the extension started. Safari can keep an older copy running after a rebuild: two copies
   * see different tab ids ("Tab not found"), and an older one can take a command and never answer it (2026-12-03/04).
   * So commands go to the newest copy only; when a newer one appears, the older copies' open polls are told 410 (they
   * stop) and the commands they hold go to the newer one. A command is never handed out twice otherwise: a click
   * that is only slow must not land twice.
   */
  let newest = 0;
  const give = (p: Pending): void => {
    const poller = pollers.shift();
    if (poller) {
      waiting.set(p.id, { p, by: poller.started });
      poller.take(p);
    } else queue.push(p);
  };
  const newer = (started: number): void => {
    newest = started;
    for (const old of pollers.filter((x) => x.started < started)) {
      pollers.splice(pollers.indexOf(old), 1);
      old.take(null);
    }
    for (const [id, w] of waiting)
      if (w.by < started) {
        waiting.delete(id);
        queue.unshift(w.p);
      }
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
      // A result is taken from any copy: what it did in Safari is done, and must not be done again by another.
      if (path === "/result") {
        const r = (await req.json()) as BrowserResult & { id?: string };
        const p = r.id ? waiting.get(r.id)?.p : undefined;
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
      if (started < newest) return json({ error: "a newer copy of 도리 손 is running" }, 410);
      if (started > newest) newer(started);
      lastPoll = now();
      const next = queue.shift();
      if (next) {
        waiting.set(next.id, { p: next, by: started });
        return json({ id: next.id, op: next.cmd.op, args: next.cmd.args ?? {} });
      }
      // A poll from a reloaded or switched-off extension is gone; it must not take a command with it.
      const p = await new Promise<Pending | null | undefined>((resolve) => {
        const me = { started, take: resolve };
        const drop = () => {
          const i = pollers.indexOf(me);
          if (i >= 0) pollers.splice(i, 1);
          resolve(undefined);
        };
        pollers.push(me);
        setTimeout(drop, POLL_MS);
        req.signal.addEventListener("abort", drop);
      });
      if (p === null) return json({ error: "a newer copy of 도리 손 is running" }, 410);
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

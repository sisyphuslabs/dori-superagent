/**
 * The bridge between 맥손 and 도리 손, the Safari extension in the owner's own Safari (지브 결정 2026-12-03, '나').
 * It listens on 127.0.0.1 only. The extension long-polls `/poll` and posts `/result`; those two take only a
 * `safari-web-extension://` origin, which a web page cannot forge. Commands come in on `/cmd` with the token kept in
 * `secrets/browser-bridge.token` (0600), so only this Mac's dori can drive the hand.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { DoriConfig } from "./config.ts";

export const BRIDGE_PORT = 47613;
const POLL_MS = 25_000;
export const CMD_MS = 45_000;

export type BrowserOp = "tabs" | "open" | "go" | "snapshot" | "text" | "click" | "type" | "scroll" | "back";
export type BrowserCmd = { readonly op: BrowserOp; readonly args?: Record<string, unknown> };
export type BrowserResult = { readonly ok: boolean; readonly data?: unknown; readonly error?: string };

export const tokenPath = (config: DoriConfig): string =>
  join(dirname(config.stateDir), "secrets", "browser-bridge.token");

/** The shared token, made once (random, 0600). */
export const bridgeToken = (config: DoriConfig): string => {
  const f = tokenPath(config);
  if (!existsSync(f)) {
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("hex"), { mode: 0o600 });
    chmodSync(f, 0o600);
  }
  return readFileSync(f, "utf8").trim();
};

/** Only the extension may poll or answer: Safari sends its own origin, a page cannot send that one. */
export const fromExtension = (req: Request): boolean =>
  (req.headers.get("origin") ?? "").startsWith("safari-web-extension://");

type Pending = { readonly id: string; readonly cmd: BrowserCmd; readonly done: (r: BrowserResult) => void };

/** The queue in the middle: commands wait for a poll, results wake the command that asked. */
export const makeBridge = (token: string, now = () => Date.now()) => {
  const queue: Pending[] = [];
  const waiting = new Map<string, Pending>();
  const pollers: ((p: Pending | undefined) => void)[] = [];
  let lastPoll = 0;
  const hand = (p: Pending): void => {
    const poller = pollers.shift();
    if (poller) {
      waiting.set(p.id, p);
      poller(p);
    } else queue.push(p);
  };
  const json = (body: unknown, status = 200): Response =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fetch = async (req: Request): Promise<Response> => {
    const path = new URL(req.url).pathname;
    if (path === "/poll" || path === "/result") {
      if (!fromExtension(req)) return json({ error: "extension only" }, 403);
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
        waiting.set(next.id, next);
        return json({ id: next.id, op: next.cmd.op, args: next.cmd.args ?? {} });
      }
      const p = await new Promise<Pending | undefined>((resolve) => {
        pollers.push(resolve);
        setTimeout(() => {
          const i = pollers.indexOf(resolve);
          if (i >= 0) pollers.splice(i, 1);
          resolve(undefined);
        }, POLL_MS);
      });
      return p ? json({ id: p.id, op: p.cmd.op, args: p.cmd.args ?? {} }) : new Response(null, { status: 204 });
    }
    if (path === "/cmd" && req.method === "POST") {
      if (req.headers.get("x-dori-token") !== token) return json({ error: "bad token" }, 403);
      const cmd = (await req.json()) as BrowserCmd;
      const r = await new Promise<BrowserResult>((resolve) => {
        const id = crypto.randomUUID();
        hand({ id, cmd, done: resolve });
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

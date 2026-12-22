import { randomBytes, timingSafeEqual } from "node:crypto";

import { Refusal } from "./refusal.ts";
import type { VaultAuditEntry } from "./vault-store.ts";
import { appendAudit, getSecretMeta, originAllowed, resolveSecretValue } from "./vault-store.ts";

export type VaultFetchInput = {
  readonly id: string;
  readonly url: string;
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly timeoutMs?: number;
  readonly lane?: string;
};

export type VaultFetchResult = {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly redacted: boolean;
};

export type VaultFetchFn = (input: string, init: RequestInit) => Promise<Response>;
export type VaultProxyHandle = { readonly url: string; readonly token: string; stop(): void };

type VaultExecOpts = {
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => number;
  readonly fetchFn?: VaultFetchFn;
};

const ALLOWED_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]);
const DEFAULT_TIMEOUT_MS = 30_000;
const MIN_SCRUB_LEN = 6;
const STRIP_REQ_HEADERS = new Set(["x-dori-proxy-token", "x-dori-secret", "x-dori-target", "host", "content-length"]);
const STRIP_RES_HEADERS = new Set(["content-length", "transfer-encoding", "content-encoding"]);

const parseUrlParts = (raw: string): { readonly origin: string; readonly path: string } => {
  try {
    const parsed = new URL(raw);
    return { origin: parsed.origin, path: parsed.pathname };
  } catch {
    return { origin: "", path: "" };
  }
};

const scrubText = (text: string, secret: string): { readonly text: string; readonly redacted: boolean } =>
  secret.length >= MIN_SCRUB_LEN && text.includes(secret)
    ? { text: text.replaceAll(secret, "[REDACTED]"), redacted: true }
    : { text, redacted: false };

const tokenMatches = (provided: string | null, expectedBuf: Buffer): boolean => {
  if (!provided) return false;
  const actualBuf = Buffer.from(provided, "utf8");
  return actualBuf.byteLength === expectedBuf.byteLength && timingSafeEqual(actualBuf, expectedBuf);
};

const makeAudit = (
  base: {
    readonly at: string;
    readonly itemId: string;
    readonly origin: string;
    readonly path: string;
    readonly method: string;
    readonly outcome: "allowed" | "refused";
  },
  reason?: string,
  lane?: string,
): VaultAuditEntry => ({
  ...base,
  ...(reason !== undefined ? { reason } : {}),
  ...(lane !== undefined ? { lane } : {}),
});

export async function vaultFetch(
  root: string,
  input: VaultFetchInput,
  opts?: VaultExecOpts,
): Promise<VaultFetchResult> {
  const method = (input.method ?? "GET").trim().toUpperCase();
  if (!ALLOWED_METHODS.has(method)) throw new Refusal(`unsupported HTTP method: ${method || "(empty)"}`);
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Refusal(`invalid timeoutMs: ${String(timeoutMs)}`);

  const at = new Date((opts?.now ?? Date.now)()).toISOString();
  const parts = parseUrlParts(input.url);
  const meta = getSecretMeta(root, input.id);
  if (!meta) {
    appendAudit(
      root,
      makeAudit(
        { at, itemId: input.id, origin: parts.origin, path: parts.path, method, outcome: "refused" },
        "unknown secret",
        input.lane,
      ),
    );
    throw new Refusal(`unknown secret: ${input.id}`);
  }

  const check = originAllowed(meta, input.url);
  if (!check.ok) {
    appendAudit(
      root,
      makeAudit(
        { at, itemId: meta.id, origin: parts.origin, path: parts.path, method, outcome: "refused" },
        check.reason,
        input.lane,
      ),
    );
    throw new Refusal(`secret ${meta.id} refused: ${check.reason}`);
  }

  const { value } = resolveSecretValue(root, meta.id, opts?.env);
  const authHeaderLower = meta.headerName.toLowerCase();
  const headers: Record<string, string> = {};
  for (const [key, val] of Object.entries(input.headers ?? {})) {
    if (key.toLowerCase() !== authHeaderLower) headers[key] = val;
  }
  headers[meta.headerName] = `${meta.headerPrefix}${value}`;

  const runFetch: VaultFetchFn = opts?.fetchFn ?? ((target, init) => fetch(target, init));
  const response = await runFetch(check.url.href, {
    method,
    headers,
    ...(input.body !== undefined ? { body: input.body } : {}),
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs),
  });

  let redacted = false;
  const scrubbedHeaders: Record<string, string> = {};
  response.headers.forEach((val, key) => {
    const scrubbed = scrubText(val, value);
    if (scrubbed.redacted) redacted = true;
    scrubbedHeaders[key] = scrubbed.text;
  });

  const bodyScrub = scrubText(await response.text(), value);
  if (bodyScrub.redacted) redacted = true;

  appendAudit(
    root,
    makeAudit(
      { at, itemId: meta.id, origin: check.url.origin, path: check.url.pathname, method, outcome: "allowed" },
      undefined,
      input.lane,
    ),
  );
  return { status: response.status, headers: scrubbedHeaders, body: bodyScrub.text, redacted };
}

export function startVaultProxy(root: string, opts?: VaultExecOpts & { readonly lane?: string }): VaultProxyHandle {
  const token = randomBytes(32).toString("hex");
  const expectedBuf = Buffer.from(token, "utf8");
  const execOpts: VaultExecOpts = {
    ...(opts?.env !== undefined ? { env: opts.env } : {}),
    ...(opts?.now !== undefined ? { now: opts.now } : {}),
    ...(opts?.fetchFn !== undefined ? { fetchFn: opts.fetchFn } : {}),
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req: Request): Promise<Response> {
      if (!tokenMatches(req.headers.get("x-dori-proxy-token"), expectedBuf)) {
        return Response.json({ error: "unauthorized" }, { status: 401 });
      }
      const id = req.headers.get("x-dori-secret")?.trim() ?? "";
      const target = req.headers.get("x-dori-target")?.trim() ?? "";
      if (!id || !target) {
        return Response.json({ error: "missing X-Dori-Secret or X-Dori-Target header" }, { status: 400 });
      }

      const forwardedHeaders: Record<string, string> = {};
      req.headers.forEach((val, key) => {
        if (!STRIP_REQ_HEADERS.has(key.toLowerCase())) forwardedHeaders[key] = val;
      });
      const method = req.method.toUpperCase();
      const body = method !== "GET" && method !== "HEAD" && req.body !== null ? await req.text() : undefined;

      try {
        const result = await vaultFetch(
          root,
          {
            id,
            url: target,
            method,
            headers: forwardedHeaders,
            ...(body !== undefined ? { body } : {}),
            ...(opts?.lane !== undefined ? { lane: opts.lane } : {}),
          },
          execOpts,
        );
        const resHeaders = new Headers();
        for (const [key, val] of Object.entries(result.headers)) {
          if (!STRIP_RES_HEADERS.has(key.toLowerCase())) resHeaders.set(key, val);
        }
        const nullBody = result.status === 204 || result.status === 205 || result.status === 304 || method === "HEAD";
        return new Response(nullBody ? null : result.body, { status: result.status, headers: resHeaders });
      } catch (err) {
        if (err instanceof Refusal) return Response.json({ error: err.message }, { status: 403 });
        return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status: 502 });
      }
    },
  });

  return {
    url: server.url.origin,
    token,
    stop(): void {
      void server.stop(true);
    },
  };
}

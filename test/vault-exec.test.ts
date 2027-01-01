import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Refusal } from "../src/refusal.ts";
import type { VaultFetchFn } from "../src/vault-exec.ts";
import { startVaultProxy, vaultFetch } from "../src/vault-exec.ts";
import { readAudit, revokeSecret, setSecret } from "../src/vault-store.ts";

const SECRET = "sk-live-secret-9876543210";
const FIXED_NOW = 1_760_000_000_000;
const temps: string[] = [];

const makeRoot = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "dori-vault-exec-"));
  temps.push(dir);
  return dir;
};

afterEach(() => {
  while (temps.length > 0) {
    const dir = temps.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("vaultFetch", () => {
  test("injects auth header, strips caller override, and logs allowed audit without secret leakage", async () => {
    const root = makeRoot();
    setSecret(root, { id: "openai-key", value: SECRET, origins: ["https://api.openai.com"], paths: ["/v1/"] });

    let seenUrl = "";
    let seenInit: RequestInit | undefined;
    const fetchFn: VaultFetchFn = async (url, init) => {
      seenUrl = url;
      seenInit = init;
      return new Response('{"ok":true}', { status: 200, headers: { "content-type": "application/json" } });
    };

    const res = await vaultFetch(
      root,
      {
        id: "openai-key",
        url: "https://api.openai.com/v1/models",
        method: "post",
        headers: {
          authorization: "Bearer attacker-override",
          Authorization: "Bearer second-override",
          "X-Trace": "trace-1",
        },
        body: '{"ping":true}',
        lane: "lane-42",
      },
      { now: () => FIXED_NOW, fetchFn },
    );

    expect(seenUrl).toBe("https://api.openai.com/v1/models");
    expect(seenInit?.method).toBe("POST");
    expect(seenInit?.redirect).toBe("manual");
    expect(seenInit?.body).toBe('{"ping":true}');
    const sent = seenInit?.headers as Record<string, string>;
    expect(sent["Authorization"]).toBe(`Bearer ${SECRET}`);
    expect(sent["authorization"]).toBeUndefined();
    expect(sent["X-Trace"]).toBe("trace-1");
    expect(res).toMatchObject({ status: 200, redacted: false, body: '{"ok":true}' });

    const entries = readAudit(root);
    expect(entries).toEqual([
      {
        at: new Date(FIXED_NOW).toISOString(),
        itemId: "openai-key",
        origin: "https://api.openai.com",
        path: "/v1/models",
        method: "POST",
        outcome: "allowed",
        lane: "lane-42",
      },
    ]);
    const rawAudit = readFileSync(join(root, "vault", "access.jsonl"), "utf8");
    expect(rawAudit).not.toContain(SECRET);
    expect(rawAudit).not.toContain("Bearer");
  });

  test("refuses bad origin, bad path, remote http, unknown, invalid method, and revoked before fetch", async () => {
    const root = makeRoot();
    setSecret(root, { id: "scoped-key", value: SECRET, origins: ["https://api.example.com"], paths: ["/v1/"] });

    const callsRef = { count: 0 };
    const fetchFn: VaultFetchFn = async () => {
      callsRef.count += 1;
      return new Response("unexpected");
    };
    const opts = { now: () => FIXED_NOW, fetchFn };

    await expect(
      vaultFetch(root, { id: "scoped-key", url: "https://api.example.com/v1/ok", method: "CONNECT" }, opts),
    ).rejects.toBeInstanceOf(Refusal);
    for (const req of [
      { id: "missing-key", url: "https://api.example.com/v1/ok" },
      { id: "scoped-key", url: "https://evil.example.com/v1/ok" },
      { id: "scoped-key", url: "https://api.example.com/v2/other" },
      { id: "scoped-key", url: "http://api.example.com/v1/ok" },
    ]) {
      await expect(vaultFetch(root, req, opts)).rejects.toBeInstanceOf(Refusal);
    }

    revokeSecret(root, "scoped-key");
    await expect(vaultFetch(root, { id: "scoped-key", url: "https://api.example.com/v1/ok" }, opts)).rejects.toThrow(
      Refusal,
    );

    expect(callsRef.count).toBe(0);
    const entries = readAudit(root);
    expect(entries).toHaveLength(5);
    expect(entries.every((entry) => entry.outcome === "refused")).toBe(true);
    expect(entries[0]?.reason).toBe("unknown secret");
  });

  test("passes redirect manual and never follows 302 redirect to another host", async () => {
    const root = makeRoot();
    let otherHostHits = 0;
    const otherServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        otherHostHits += 1;
        return new Response("leaked");
      },
    });
    const redirectServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return new Response("", { status: 302, headers: { location: `${otherServer.url.origin}/steal` } });
      },
    });

    try {
      setSecret(root, { id: "redir-key", value: SECRET, origins: [redirectServer.url.origin] });
      const res = await vaultFetch(root, { id: "redir-key", url: `${redirectServer.url.origin}/start` });
      expect(res.status).toBe(302);
      expect(res.headers["location"]).toBe(`${otherServer.url.origin}/steal`);
      expect(otherHostHits).toBe(0);
    } finally {
      void redirectServer.stop(true);
      void otherServer.stop(true);
    }
  });

  test("scrubs echoed secret from response body and response headers", async () => {
    const root = makeRoot();
    setSecret(root, { id: "echo-key", value: SECRET, origins: ["https://echo.example.com"] });

    const fetchFn: VaultFetchFn = async () =>
      new Response(`echo=${SECRET} again=${SECRET}`, {
        status: 200,
        headers: { "x-echo-auth": `Bearer ${SECRET}`, "x-safe": "plain" },
      });

    const res = await vaultFetch(root, { id: "echo-key", url: "https://echo.example.com/check" }, { fetchFn });
    expect(res.redacted).toBe(true);
    expect(res.body).toBe("echo=[REDACTED] again=[REDACTED]");
    expect(res.headers["x-echo-auth"]).toBe("Bearer [REDACTED]");
    expect(res.headers["x-safe"]).toBe("plain");
  });
});

describe("startVaultProxy", () => {
  test("enforces token, target policy, header stripping, injection, scrubbing, and clean stop", async () => {
    const root = makeRoot();
    const seen = { hits: 0, auth: null as string | null, proxyHeader: null as string | null, body: "" };

    const target = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req: Request) {
        seen.hits += 1;
        seen.auth = req.headers.get("authorization");
        seen.proxyHeader = req.headers.get("x-dori-proxy-token");
        seen.body = await req.text();
        return new Response(`body:${SECRET}:${seen.body}`, {
          status: 200,
          headers: { "x-leaked": `val=${SECRET}` },
        });
      },
    });
    const proxy = startVaultProxy(root, { lane: "proxy-lane" });

    try {
      setSecret(root, { id: "proxy-key", value: SECRET, origins: [target.url.origin] });

      const noToken = await fetch(proxy.url, {
        headers: { "X-Dori-Secret": "proxy-key", "X-Dori-Target": `${target.url.origin}/ok` },
      });
      const badToken = await fetch(proxy.url, {
        headers: {
          "X-Dori-Proxy-Token": "0".repeat(proxy.token.length),
          "X-Dori-Secret": "proxy-key",
          "X-Dori-Target": `${target.url.origin}/ok`,
        },
      });
      const missingTarget = await fetch(proxy.url, {
        headers: { "X-Dori-Proxy-Token": proxy.token, "X-Dori-Secret": "proxy-key" },
      });
      const refused = await fetch(proxy.url, {
        headers: {
          "X-Dori-Proxy-Token": proxy.token,
          "X-Dori-Secret": "proxy-key",
          "X-Dori-Target": "https://blocked.example.com/data",
        },
      });
      expect([noToken.status, badToken.status, missingTarget.status, refused.status]).toEqual([401, 401, 400, 403]);
      expect(seen.hits).toBe(0);

      const ok = await fetch(proxy.url, {
        method: "POST",
        headers: {
          "X-Dori-Proxy-Token": proxy.token,
          "X-Dori-Secret": "proxy-key",
          "X-Dori-Target": `${target.url.origin}/submit`,
          Authorization: "Bearer spoofed",
        },
        body: "payload-1",
      });
      expect(ok.status).toBe(200);
      expect(await ok.text()).toBe("body:[REDACTED]:payload-1");
      expect(ok.headers.get("x-leaked")).toBe("val=[REDACTED]");
      expect(seen).toEqual({ hits: 1, auth: `Bearer ${SECRET}`, proxyHeader: null, body: "payload-1" });
      expect(readAudit(root).at(-1)?.lane).toBe("proxy-lane");
    } finally {
      proxy.stop();
      void target.stop(true);
    }
  });
});

import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Refusal } from "../src/refusal.ts";
import {
  appendAudit,
  getSecretMeta,
  grantOrigin,
  listSecrets,
  normalizeAllowedOrigin,
  originAllowed,
  readAudit,
  resolveSecretValue,
  revokeSecret,
  setSecret,
  validateSecretId,
  type SecretKind,
  type VaultAuditEntry,
  type VaultItemMeta,
} from "../src/vault-store.ts";

const POSIX = process.platform !== "win32";
const dirs: string[] = [];
const makeRoot = (): string => {
  const dir = fs.mkdtempSync(join(tmpdir(), "dori-vault-test-"));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  while (dirs.length > 0) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("vault-store validation and origin rules", () => {
  test("validateSecretId enforces lowercase slug format", () => {
    expect(validateSecretId("openai-prod-1")).toBe("openai-prod-1");
    for (const bad of ["", "a", "-bad", "BadCase", "../escape", "has space", "a".repeat(62)]) {
      expect(() => validateSecretId(bad)).toThrow(Refusal);
    }
  });

  test("normalizeAllowedOrigin allows https and loopback http, refuses remote http, creds, wildcards", () => {
    expect(normalizeAllowedOrigin("https://api.example.com/v1/chat?x=1")).toBe("https://api.example.com");
    expect(normalizeAllowedOrigin("http://localhost:3000/test")).toBe("http://localhost:3000");
    expect(normalizeAllowedOrigin("http://127.0.0.1:8080")).toBe("http://127.0.0.1:8080");
    expect(normalizeAllowedOrigin("http://[::1]:8080")).toBe("http://[::1]:8080");
    for (const bad of [
      "http://api.example.com",
      "https://user:pass@api.example.com",
      "https://*.example.com",
      "*",
      "ftp://api.example.com",
      "file:///etc/passwd",
      "not-a-url",
    ]) {
      expect(() => normalizeAllowedOrigin(bad)).toThrow(Refusal);
    }
  });

  test("originAllowed enforces origin, path prefix boundaries, credentials, and revocation", () => {
    const meta: VaultItemMeta = {
      id: "demo-key",
      kind: "api-key",
      label: "demo",
      allowedOrigins: ["https://api.example.com", "http://127.0.0.1:9000"],
      allowedPaths: ["/v1/chat", "v2/"],
      headerName: "Authorization",
      headerPrefix: "Bearer ",
      last4: "6789",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      revoked: false,
    };
    expect(originAllowed(meta, "https://api.example.com/v1/chat").ok).toBe(true);
    expect(originAllowed(meta, "https://api.example.com/v1/chat/completions").ok).toBe(true);
    expect(originAllowed(meta, "http://127.0.0.1:9000/v2/items").ok).toBe(true);
    expect(originAllowed(meta, "https://api.example.com/v1/chat2").ok).toBe(false);
    expect(originAllowed(meta, "https://api.example.com/v1/../admin").ok).toBe(false);
    expect(originAllowed(meta, "https://evil.example.com/v1/chat").ok).toBe(false);
    expect(originAllowed(meta, "http://api.example.com/v1/chat").ok).toBe(false);
    expect(originAllowed(meta, "https://u:p@api.example.com/v1/chat").ok).toBe(false);
    expect(originAllowed({ ...meta, revoked: true }, "https://api.example.com/v1/chat").ok).toBe(false);
  });
});

describe("vault-store encryption, tamper detection, and key modes", () => {
  test("encrypts secret at rest and never leaks raw value in file or metadata", () => {
    const root = makeRoot();
    const secret = "sk-super-secret-value-987654";
    const kind: SecretKind = "token";
    const meta = setSecret(
      root,
      { id: "github-api", value: secret, origins: ["https://api.github.com/repos"], paths: ["repos"], kind },
      { env: {}, now: 1_700_000_000_000 },
    );
    expect(meta.last4).toBe("7654");
    expect(meta.allowedOrigins).toEqual(["https://api.github.com"]);
    expect(meta.allowedPaths).toEqual(["/repos"]);
    expect(meta.headerName).toBe("Authorization");
    expect(meta.headerPrefix).toBe("Bearer ");

    const rawFile = fs.readFileSync(join(root, "vault", "items", "github-api.json"), "utf8");
    expect(rawFile).not.toContain(secret);
    expect(JSON.stringify(getSecretMeta(root, "github-api"))).not.toContain(secret);
    expect(JSON.stringify(listSecrets(root))).not.toContain(secret);
    expect(resolveSecretValue(root, "github-api", {})).toEqual({ meta, value: secret });

    const short = setSecret(
      root,
      { id: "short-key", value: "abc123", origins: ["https://api.example.com"], headerName: "X-API-Key" },
      { env: {}, now: 1_700_000_000_000 },
    );
    expect(short.last4).toBe("****");
    expect(short.headerPrefix).toBe("");

    const empty = { id: "bad-val", value: "", origins: ["https://a.com"] };
    expect(() => setSecret(root, empty, { env: {} })).toThrow(Refusal);
    const badHdr = { id: "bad-hdr", value: "12345678", origins: ["https://a.com"], headerName: "Bad Hdr" };
    expect(() => setSecret(root, badHdr, { env: {} })).toThrow(Refusal);
    const badPre = { id: "bad-pre", value: "12345678", origins: ["https://a.com"], headerPrefix: "Bearer\r\nX:" };
    expect(() => setSecret(root, badPre, { env: {} })).toThrow(Refusal);
  });

  test("detects AAD mismatch on swapped ciphertext and auth tag tampering", () => {
    const root = makeRoot();
    setSecret(root, { id: "secret-a", value: "alpha-secret-1111", origins: ["https://a.example.com"] }, { env: {} });
    const fileA = join(root, "vault", "items", "secret-a.json");
    const fileB = join(root, "vault", "items", "secret-b.json");

    // Verbatim copy to a different secret id fails.
    fs.copyFileSync(fileA, fileB);
    expect(() => resolveSecretValue(root, "secret-b", {})).toThrow(Refusal);

    // Rewriting meta.id to match target filename still fails AES-GCM AAD verification.
    const parsed = JSON.parse(fs.readFileSync(fileA, "utf8")) as {
      v: 1;
      meta: { id: string };
      enc: { alg: string; iv: string; tag: string; data: string };
    };
    fs.writeFileSync(fileB, JSON.stringify({ ...parsed, meta: { ...parsed.meta, id: "secret-b" } }));
    expect(() => resolveSecretValue(root, "secret-b", {})).toThrow(Refusal);

    // Flipping a byte in the auth tag fails decryption.
    const badTag = Buffer.from(parsed.enc.tag, "base64");
    badTag[0] = (badTag[0] ?? 0) ^ 0xff;
    fs.writeFileSync(fileA, JSON.stringify({ ...parsed, enc: { ...parsed.enc, tag: badTag.toString("base64") } }));
    expect(() => resolveSecretValue(root, "secret-a", {})).toThrow(Refusal);
  });

  test("enforces 0600 permissions and O_NOFOLLOW on master.key", () => {
    const root = makeRoot();
    const input = { id: "perm-test", value: "top-secret-value-1", origins: ["https://api.example.com"] };
    setSecret(root, input, { env: {} });
    const keyPath = join(root, "vault", "master.key");
    if (POSIX) {
      expect(fs.statSync(join(root, "vault")).mode & 0o777).toBe(0o700);
      expect(fs.statSync(keyPath).mode & 0o777).toBe(0o600);
      expect(fs.statSync(join(root, "vault", "items", "perm-test.json")).mode & 0o777).toBe(0o600);

      fs.chmodSync(keyPath, 0o644);
      expect(() => resolveSecretValue(root, "perm-test", {})).toThrow(Refusal);
      fs.chmodSync(keyPath, 0o600);
      expect(resolveSecretValue(root, "perm-test", {}).value).toBe("top-secret-value-1");

      const decoy = join(root, "decoy.key");
      fs.copyFileSync(keyPath, decoy);
      fs.chmodSync(decoy, 0o600);
      fs.rmSync(keyPath);
      fs.symlinkSync(decoy, keyPath);
      expect(() => resolveSecretValue(root, "perm-test", {})).toThrow(Refusal);
    }
  });

  test("supports DORI_VAULT_PASSPHRASE scrypt key derivation", () => {
    const root = makeRoot();
    const env = { DORI_VAULT_PASSPHRASE: "correct-horse-battery-staple" };
    setSecret(root, { id: "pass-item", value: "scrypt-secret-9999", origins: ["https://api.example.com"] }, { env });
    expect(fs.existsSync(join(root, "vault", "vault.salt"))).toBe(true);
    expect(fs.existsSync(join(root, "vault", "master.key"))).toBe(false);
    if (POSIX) expect(fs.statSync(join(root, "vault", "vault.salt")).mode & 0o777).toBe(0o600);

    expect(resolveSecretValue(root, "pass-item", env).value).toBe("scrypt-secret-9999");
    expect(() => resolveSecretValue(root, "pass-item", { DORI_VAULT_PASSPHRASE: "wrong-pass" })).toThrow(Refusal);
    expect(() => resolveSecretValue(root, "pass-item", {})).toThrow(Refusal);
  });
});

describe("vault-store lifecycle and audit log", () => {
  test("grantOrigin, revokeSecret, and listSecrets behave deterministically", () => {
    const root = makeRoot();
    setSecret(
      root,
      { id: "svc-token", value: "tok-abcdef-123456", origins: ["https://a.example.com"] },
      { env: {}, now: 1_000 },
    );
    const granted = grantOrigin(root, "svc-token", "https://b.example.com/ignored", ["v1"], 2_000);
    expect(granted.allowedOrigins).toEqual(["https://a.example.com", "https://b.example.com"]);
    expect(granted.allowedPaths).toEqual(["/v1"]);
    expect(granted.updatedAt).toBe(new Date(2_000).toISOString());
    expect(resolveSecretValue(root, "svc-token", {}).value).toBe("tok-abcdef-123456");

    const revoked = revokeSecret(root, "svc-token", 3_000);
    expect(revoked.revoked).toBe(true);
    expect(listSecrets(root)).toEqual([]);
    expect(listSecrets(root, { includeRevoked: true }).map((m) => m.id)).toEqual(["svc-token"]);
    expect(() => resolveSecretValue(root, "svc-token", {})).toThrow(Refusal);
    expect(() => grantOrigin(root, "svc-token", "https://c.example.com")).toThrow(Refusal);
  });

  test("appendAudit and readAudit persist JSONL entries with 0600 permissions and limit", () => {
    const root = makeRoot();
    expect(readAudit(root)).toEqual([]);
    for (let i = 1; i <= 5; i++) {
      const entry: VaultAuditEntry = {
        at: new Date(i * 1_000).toISOString(),
        itemId: "svc-token",
        origin: "https://a.example.com",
        path: `/v1/${i}`,
        method: "GET",
        outcome: i % 2 === 0 ? "refused" : "allowed",
        ...(i % 2 === 0 ? { reason: "path denied" } : {}),
        lane: "lane-1",
      };
      appendAudit(root, entry);
    }
    if (POSIX) expect(fs.statSync(join(root, "vault", "access.jsonl")).mode & 0o777).toBe(0o600);
    expect(readAudit(root)).toHaveLength(5);
    expect(readAudit(root, 2).map((e) => e.path)).toEqual(["/v1/4", "/v1/5"]);
    expect(readAudit(root, 0)).toEqual([]);
  });
});

// Encrypted local secret store with origin-scoped metadata and JSONL access audit log.
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import * as fs from "node:fs";
import { join } from "node:path";
import { Refusal } from "./refusal.ts";

export type SecretKind = "api-key" | "token" | "sign-in" | "note";
export type VaultItemMeta = {
  readonly id: string;
  readonly kind: SecretKind;
  readonly label: string;
  readonly allowedOrigins: readonly string[];
  readonly allowedPaths: readonly string[];
  readonly headerName: string;
  readonly headerPrefix: string;
  readonly last4: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly revoked: boolean;
};
export type VaultAuditEntry = {
  readonly at: string;
  readonly itemId: string;
  readonly origin: string;
  readonly path: string;
  readonly method: string;
  readonly outcome: "allowed" | "refused";
  readonly reason?: string;
  readonly lane?: string;
};
type EncPayload = { readonly alg: "aes-256-gcm"; readonly iv: string; readonly tag: string; readonly data: string };
type StoredVaultItem = { readonly v: 1; readonly meta: VaultItemMeta; readonly enc: EncPayload };

const SECRET_ID_RE = /^[a-z0-9][a-z0-9-]{1,60}$/;
const HEADER_NAME_RE = /^[A-Za-z0-9-]+$/;
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const POSIX = process.platform !== "win32";
const itemFile = (root: string, id: string): string => join(root, "vault", "items", `${id}.json`);
const aadFor = (id: string): Buffer => Buffer.from(`dori-vault:v1:${id}`, "utf8");
const dedupe = (items: readonly string[]): string[] => [...new Set(items)];
const isoNow = (now?: number): string => new Date(now ?? Date.now()).toISOString();
const b64 = (buf: Buffer): string => buf.toString("base64");
const chmod = (file: string, mode: number): void => (POSIX ? fs.chmodSync(file, mode) : undefined);
const normPath = (p: string): string => (p.startsWith("/") ? p : `/${p}`);
const normPaths = (paths?: readonly string[]): string[] =>
  dedupe((paths ?? []).flatMap((p) => (p.trim() ? [normPath(p.trim())] : [])));

const ensureDirs = (root: string): void => {
  for (const dir of [join(root, "vault"), join(root, "vault", "items")]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmod(dir, 0o700);
  }
};
const readKeyFile = (file: string, label: string, create: boolean): Buffer => {
  if (create && !fs.existsSync(file)) {
    try {
      fs.writeFileSync(file, randomBytes(32), { flag: "wx", mode: 0o600 });
      chmod(file, 0o600);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  }
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  } catch {
    throw new Refusal(`${label} not found or unreadable`);
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || (POSIX && (st.mode & 0o077) !== 0)) throw new Refusal(`${label} must be a 0600 regular file`);
    const buf = fs.readFileSync(fd);
    if (buf.length !== 32) throw new Refusal(`${label} has invalid length`);
    return buf;
  } finally {
    fs.closeSync(fd);
  }
};
const loadKey = (root: string, env: NodeJS.ProcessEnv, create: boolean): Buffer => {
  const pass = env["DORI_VAULT_PASSPHRASE"];
  return pass
    ? scryptSync(pass, readKeyFile(join(root, "vault", "vault.salt"), "vault salt", create), 32)
    : readKeyFile(join(root, "vault", "master.key"), "vault master key", create);
};
const readStored = (root: string, id: string): StoredVaultItem | undefined => {
  const file = itemFile(root, validateSecretId(id));
  return fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, "utf8")) as StoredVaultItem) : undefined;
};
const requireStored = (root: string, id: string, allowRevoked = false): StoredVaultItem => {
  const stored = readStored(root, id);
  if (!stored) throw new Refusal(`unknown secret: ${id}`);
  if (!allowRevoked && stored.meta.revoked) throw new Refusal(`secret ${id} is revoked`);
  return stored;
};
const saveStored = (root: string, record: StoredVaultItem): VaultItemMeta => {
  const file = itemFile(root, record.meta.id);
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    chmod(tmp, 0o600);
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
  return record.meta;
};
const checkOriginUrl = (url: URL): string | undefined => {
  if (url.username || url.password || url.origin === "null" || !url.hostname || url.hostname.includes("*")) return;
  return url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.has(url.hostname)) ? url.origin : undefined;
};
const pathMatches = (pathname: string, raw: string): boolean => {
  const p = normPath(raw);
  return p === "/" || pathname === p || pathname.startsWith(p.endsWith("/") ? p : `${p}/`);
};

export function validateSecretId(id: string): string {
  if (!SECRET_ID_RE.test(id)) throw new Refusal(`invalid secret id ${JSON.stringify(id)}`);
  return id;
}
export function normalizeAllowedOrigin(raw: string): string {
  const trimmed = raw.trim();
  const url = trimmed && !trimmed.includes("*") ? URL.parse(trimmed) : null;
  const origin = url ? checkOriginUrl(url) : undefined;
  if (!origin) throw new Refusal(`invalid or disallowed origin: ${JSON.stringify(raw)}`);
  return origin;
}
export function originAllowed(
  meta: VaultItemMeta,
  rawUrl: string,
): { readonly ok: true; readonly url: URL } | { readonly ok: false; readonly reason: string } {
  if (meta.revoked) return { ok: false, reason: "secret is revoked" };
  const url = URL.parse(rawUrl);
  if (!url) return { ok: false, reason: "invalid target url" };
  const origin = checkOriginUrl(url);
  if (!origin) return { ok: false, reason: `disallowed origin or credentials: ${url.origin}` };
  if (!meta.allowedOrigins.includes(origin)) return { ok: false, reason: `origin ${origin} is not allowed` };
  if (meta.allowedPaths.length > 0 && !meta.allowedPaths.some((p) => pathMatches(url.pathname, p))) {
    return { ok: false, reason: `path ${url.pathname} is not allowed` };
  }
  return { ok: true, url };
}
export function setSecret(
  root: string,
  input: {
    readonly id: string;
    readonly value: string;
    readonly origins: readonly string[];
    readonly paths?: readonly string[];
    readonly kind?: SecretKind;
    readonly label?: string;
    readonly headerName?: string;
    readonly headerPrefix?: string;
  },
  opts?: { readonly env?: NodeJS.ProcessEnv; readonly now?: number },
): VaultItemMeta {
  const id = validateSecretId(input.id);
  if (!input.value) throw new Refusal("secret value must not be empty");
  const headerName = input.headerName ?? "Authorization";
  if (!HEADER_NAME_RE.test(headerName)) throw new Refusal(`invalid header name: ${JSON.stringify(headerName)}`);
  const headerPrefix = input.headerPrefix ?? (headerName.toLowerCase() === "authorization" ? "Bearer " : "");
  if (/[\r\n]/.test(headerPrefix)) throw new Refusal("header prefix must not contain CR or LF");
  const allowedOrigins = dedupe(input.origins.map(normalizeAllowedOrigin));
  ensureDirs(root);
  const stamp = isoNow(opts?.now);
  const meta: VaultItemMeta = {
    id,
    kind: input.kind ?? "api-key",
    label: input.label?.trim() || id,
    allowedOrigins,
    allowedPaths: normPaths(input.paths),
    headerName,
    headerPrefix,
    last4: input.value.length >= 8 ? input.value.slice(-4) : "****",
    createdAt: readStored(root, id)?.meta.createdAt ?? stamp,
    updatedAt: stamp,
    revoked: false,
  };
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", loadKey(root, opts?.env ?? process.env, true), iv);
  cipher.setAAD(aadFor(id));
  const data = Buffer.concat([cipher.update(input.value, "utf8"), cipher.final()]);
  const enc: EncPayload = { alg: "aes-256-gcm", iv: b64(iv), tag: b64(cipher.getAuthTag()), data: b64(data) };
  return saveStored(root, { v: 1, meta, enc });
}
export const getSecretMeta = (root: string, id: string): VaultItemMeta | undefined => readStored(root, id)?.meta;
export function listSecrets(root: string, opts?: { readonly includeRevoked?: boolean }): VaultItemMeta[] {
  const dir = join(root, "vault", "items");
  if (!fs.existsSync(dir)) return [];
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
  const metas = files.map((f) => (JSON.parse(fs.readFileSync(join(dir, f), "utf8")) as StoredVaultItem).meta);
  return metas.filter((m) => opts?.includeRevoked || !m.revoked).sort((a, b) => a.id.localeCompare(b.id));
}
export function grantOrigin(
  root: string,
  id: string,
  origin: string,
  paths?: readonly string[],
  now?: number,
): VaultItemMeta {
  const stored = requireStored(root, id);
  const allowedOrigins = dedupe([...stored.meta.allowedOrigins, normalizeAllowedOrigin(origin)]);
  const allowedPaths = paths ? dedupe([...stored.meta.allowedPaths, ...normPaths(paths)]) : stored.meta.allowedPaths;
  const meta: VaultItemMeta = { ...stored.meta, allowedOrigins, allowedPaths, updatedAt: isoNow(now) };
  return saveStored(root, { ...stored, meta });
}
export function revokeSecret(root: string, id: string, now?: number): VaultItemMeta {
  const stored = requireStored(root, id, true);
  return saveStored(root, { ...stored, meta: { ...stored.meta, revoked: true, updatedAt: isoNow(now) } });
}
export function resolveSecretValue(
  root: string,
  id: string,
  env: NodeJS.ProcessEnv = process.env,
): { readonly meta: VaultItemMeta; readonly value: string } {
  const stored = requireStored(root, id);
  if (stored.meta.id !== id) throw new Refusal(`secret id mismatch for ${id}`);
  const key = loadKey(root, env, false);
  const iv = Buffer.from(stored.enc.iv, "base64");
  const tag = Buffer.from(stored.enc.tag, "base64");
  if (iv.length !== 12 || tag.length !== 16) throw new Refusal(`corrupt secret ciphertext: ${id}`);
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(aadFor(id));
    decipher.setAuthTag(tag);
    const data = Buffer.from(stored.enc.data, "base64");
    return { meta: stored.meta, value: Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8") };
  } catch {
    throw new Refusal(`failed to decrypt secret ${id}`);
  }
}
export function appendAudit(root: string, entry: VaultAuditEntry): void {
  ensureDirs(root);
  const file = join(root, "vault", "access.jsonl");
  fs.appendFileSync(file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  chmod(file, 0o600);
}
export function readAudit(root: string, limit = 50): VaultAuditEntry[] {
  const file = join(root, "vault", "access.jsonl");
  if (!fs.existsSync(file) || limit <= 0) return [];
  const raw = fs.readFileSync(file, "utf8").trim();
  if (!raw) return [];
  const lines = raw.split("\n").filter((l) => l.trim().length > 0);
  return lines.slice(-limit).map((l) => JSON.parse(l) as VaultAuditEntry);
}

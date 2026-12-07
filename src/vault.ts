/**
 * The Mac keychain as dori's one place for secrets (지브 2026-12-06). A secret is named by its file's name in a secrets
 * directory (`secrets/discord-token` -> `discord-token`) and lives in the login keychain as the generic password whose
 * service is `dori-<name>` and whose account is `dori`. Readers ask the keychain first and fall back to the file, so a
 * half-done move never leaves a token unread; `security` never gets a secret on its command line (ps, logs), only hex on
 * its stdin. Nothing here prints a value: errors name the service and the path.
 */
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

/** The generic password's service prefix and account, fixed so every reader looks in the same place. */
export const SERVICE_PREFIX = "dori-";
export const ACCOUNT = "dori";

export type Ran = { readonly code: number; readonly out: string; readonly err: string };

/** How the keychain is reached: the real `security`, or a recorder that stands in for it in tests. */
export type Security = {
  readonly call: (args: readonly string[]) => Ran;
  readonly script: (lines: string) => Ran;
};

const text = (b: Uint8Array | null): string => (b ? new TextDecoder().decode(b) : "");

/** A keychain that would ask someone at the screen never holds a loop: `security` is killed after this long. */
const SECURITY_TIMEOUT_MS = 10_000;
const SECURITY_BIN = "/usr/bin/security";

export const realSecurity: Security = {
  call: (args) => {
    const r = Bun.spawnSync(["security", ...args], { stdout: "pipe", stderr: "pipe", timeout: SECURITY_TIMEOUT_MS });
    return { code: r.exitCode ?? 127, out: text(r.stdout), err: text(r.stderr) };
  },
  script: (lines) => {
    const r = Bun.spawnSync(["security", "-i"], {
      stdin: new Blob([lines]),
      stdout: "pipe",
      stderr: "pipe",
      timeout: SECURITY_TIMEOUT_MS,
    });
    return { code: r.exitCode ?? 127, out: text(r.stdout), err: text(r.stderr) };
  },
};

/** The keychain a process reads through: keychain first, file second. DORI_VAULT=off (tests) keeps it to the file. */
export type Vault = {
  readonly get: (service: string) => string | undefined;
};

export const vaultOff = (env: Readonly<Record<string, string | undefined>>): boolean =>
  ["off", "0", "false", "no"].includes((env["DORI_VAULT"] ?? "").trim().toLowerCase());

/**
 * The one secrets directory whose files the keychain stands in for (`DORI_VAULT_DIR`, else `~/.dori-superagent/secrets`).
 * Another directory (another space's copy on the same Mac) is read from its files only, so two homes never share a value.
 */
export const vaultDir = (env: Readonly<Record<string, string | undefined>> = process.env): string =>
  resolve(env["DORI_VAULT_DIR"] || join(homedir(), ".dori-superagent", "secrets"));

/** `security`'s exit code for an item that is not in the keychain; any other failure is a keychain that would not answer. */
export const ITEM_NOT_FOUND = 44;

export const keychainVault = (security: Security, platform: string = process.platform): Vault => ({
  get: (service) => {
    if (platform !== "darwin") return undefined;
    const r = security.call(["find-generic-password", "-a", ACCOUNT, "-s", service, "-g"]);
    if (r.code === ITEM_NOT_FOUND) return undefined;
    const value = r.code === 0 ? parseFindPassword(r.err) : undefined;
    if (value === undefined) throw new Error(`the keychain did not hand over ${service} (security exit ${r.code})`);
    return value;
  },
});

/** `-g`'s answer, on stderr: `"text"` for a printable value, `0x6162  "ab"` when it has anything else. */
export const parseFindPassword = (out: string): string | undefined => {
  const line = out
    .split("\n")
    .map((l) => l.trimStart())
    .find((l) => l.startsWith("password: "));
  if (!line) return undefined;
  const rest = line.slice("password: ".length);
  const hex = rest.match(/^0x([0-9A-Fa-f]*) /);
  if (hex) return Buffer.from(hex[1] ?? "", "hex").toString("utf8");
  const plain = rest.match(/^"(.*)"$/s);
  return plain ? unescapeC(plain[1] ?? "") : undefined;
};

const unescapeC = (s: string): string =>
  s.replace(/\\([0-7]{3})/g, (_, oct: string) => String.fromCharCode(Number.parseInt(oct, 8)));

/**
 * A vault that keeps each value it found for `ttlMs`, so a loop asking for the same token several times a tick spawns
 * `security` once; a refusal is kept as long (a keychain that wants someone at the screen costs one wait, not one per
 * read); a miss is never kept, and a rotated value is picked up within `ttlMs`.
 */
export const cachedVault = (vault: Vault, ttlMs: number, now: () => number = Date.now): Vault => {
  const kept = new Map<string, { value?: string; error?: unknown; at: number }>();
  return {
    get: (service) => {
      const hit = kept.get(service);
      if (hit && now() - hit.at < ttlMs) {
        if (hit.error !== undefined) throw hit.error;
        return hit.value;
      }
      try {
        const value = vault.get(service);
        if (value === undefined) kept.delete(service);
        else kept.set(service, { value, at: now() });
        return value;
      } catch (error) {
        kept.set(service, { error, at: now() });
        throw error;
      }
    },
  };
};

/** A keychain to ask: the Mac's, or a `security` on PATH that stands in for it (the CLI tests on a Linux runner). */
const keychainAvailable = (): boolean => process.platform === "darwin" || Bun.which("security") !== null;

let processVault: Vault | undefined;
const defaultVault = (): Vault => {
  if (vaultOff(process.env) || !keychainAvailable()) return { get: () => undefined };
  processVault ??= cachedVault(keychainVault(realSecurity, "darwin"), 60_000);
  return processVault;
};

const readFile = (path: string): string | undefined => {
  try {
    return readFileSync(path, "utf8").trim() || undefined;
  } catch {
    return undefined;
  }
};

/**
 * The secret named `name` in `dir`: the keychain's `dori-<name>` first (only for the vault's own directory), else the
 * file `dir/<name>` read as text (trimmed), else undefined. A keychain that holds the item but will not hand it over
 * falls back to the file, and throws when there is no file: a caller must never take that for "absent" and mint a new
 * key or token in its place. `vault` and `home` are injectable for tests.
 */
export const readSecretValue = (
  dir: string,
  name: string,
  vault: Vault = defaultVault(),
  home: string = vaultDir(),
): string | undefined => {
  const file = join(dir, name);
  if (resolve(dir) !== resolve(home)) return readFile(file);
  let stored: string | undefined;
  try {
    stored = vault.get(`${SERVICE_PREFIX}${name}`);
  } catch (e) {
    const fallback = readFile(file);
    if (fallback !== undefined) return fallback;
    throw e;
  }
  return stored !== undefined ? stored || undefined : readFile(file);
};

/**
 * Every value a token file may currently hold, for comparisons that must not miss one (the Cue guard): the keychain's
 * `dori-<name>` when this is the vault's directory (a refusal is skipped, not fatal) and the file itself.
 */
export const secretCandidates = (path: string, vault: Vault = defaultVault(), home: string = vaultDir()): string[] => {
  const found = [readFile(path)];
  if (resolve(dirname(path)) === resolve(home)) {
    try {
      found.push(vault.get(`${SERVICE_PREFIX}${basename(path)}`));
    } catch {}
  }
  return found.filter((v): v is string => !!v);
};

/** A token file named by its full path (any directory): `readSecretValue(dirname(path), basename(path))`, same file read. */
export const readSecretPath = (
  path: string,
  vault: Vault = defaultVault(),
  home: string = vaultDir(),
): string | undefined => readSecretValue(dirname(path), basename(path), vault, home);

/**
 * Makes a new secret file once (0600, exclusive create): when another process made it first, its file is kept and this
 * value is dropped, so two first runs racing never leave two different keys. Returns whether this call wrote it.
 */
export const writeSecretOnce = (path: string, value: string): boolean => {
  mkdirSync(dirname(path), { recursive: true });
  try {
    writeFileSync(path, value, { mode: 0o600, flag: "wx" });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw e;
  }
  chmodSync(path, 0o600);
  return true;
};

/** `security add-generic-password -U` for `dori-<name>`, the value only as hex on `security -i`'s stdin. */
const SECRET_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export const writeSecret = (security: Security, name: string, value: string): void => {
  // The name lands unquoted on a `security -i` line: only letters, digits, dot, dash and underscore can go there.
  if (!SECRET_NAME.test(name)) throw new Error("a secret name is 1-64 letters, digits, dot, dash or underscore");
  if (!value) throw new Error(`a secret cannot be empty (${name})`);
  const hex = Buffer.from(value, "utf8").toString("hex");
  // -T names the reader the item trusts: every dori read goes through this same `security`, so none of them prompts.
  const r = security.script(
    `add-generic-password -U -a ${ACCOUNT} -s ${SERVICE_PREFIX}${name} -T ${SECURITY_BIN} -X ${hex}\n`,
  );
  if (r.code !== 0) throw new Error(`security could not store ${SERVICE_PREFIX}${name}: ${r.err.trim().slice(0, 160)}`);
};

/** Whether `dori-<name>` is in the keychain (its value is not read). */
export const hasSecret = (security: Security, name: string): boolean =>
  security.call(["find-generic-password", "-a", ACCOUNT, "-s", `${SERVICE_PREFIX}${name}`]).code === 0;

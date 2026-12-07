/** What the vault holds and what a migrate may move: keychain metadata (never a password) and the secrets directory's files. */
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { ACCOUNT, SERVICE_PREFIX, type Security } from "./vault.ts";

const DASHED_UUID = /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/;

/**
 * The labels of the `dori-<name>` generic passwords in the login keychain, sorted. `security` has no listing by
 * service, so this reads `dump-keychain` metadata (never a password) for the service and account of every item; a
 * service that is a UUID (a curated item whose secret the dump withholds) is counted in `unread`.
 */
export const vaultNames = (security: Security): { readonly names: readonly string[]; readonly unread: number } => {
  const names = new Set<string>();
  let unread = 0;
  for (const [service, account] of keychainItems(security.call(["dump-keychain"]).out)) {
    if (account !== ACCOUNT) continue;
    if (service.startsWith(SERVICE_PREFIX)) names.add(service.slice(SERVICE_PREFIX.length));
    else if (DASHED_UUID.test(service) || service === "") unread += 1;
  }
  return { names: [...names].sort(), unread };
};

/** Service and account of each item `dump-keychain` printed: the named `"svce"`/`"acct"` lines, or 0x7/0x8 hex in old dumps. */
export const keychainItems = (dump: string): Array<[string, string]> => {
  const items: Array<[string, string]> = [];
  let service: string | undefined;
  let account: string | undefined;
  const flush = (): void => {
    if (service !== undefined && account !== undefined) items.push([service, account]);
    service = undefined;
    account = undefined;
  };
  for (const line of dump.split("\n")) {
    if (/^keychain:/.test(line)) flush();
    const named = line.match(/^\s*"(svce|acct)"<blob>="((?:[^"\\]|\\.)*)"$/);
    if (named) {
      const value = (named[2] ?? "").replace(/\\(.)/g, "$1");
      if (named[1] === "svce") service = value;
      else account = value;
      continue;
    }
    const numeric = line.match(/^\s*0x0000000([78])\s+(?:(\d+)\s+)?(?:"([^"]*)"|([0-9A-Fa-f]+))\s*$/);
    if (!numeric) continue;
    const value = numeric[3] !== undefined ? numeric[3] : Buffer.from(numeric[4] ?? "", "hex").toString("utf8");
    if (numeric[1] === "7") service = value;
    else account = value;
  }
  flush();
  return items;
};

/** A file of a secrets directory that `migrate` may move: a regular file, not a backup or a half-written temp. */
export const migratable = (path: string): boolean => {
  const skip = [".bak-vault", ".bak", ".tmp"];
  const name = path.split("/").pop() ?? "";
  return !skip.some((suffix) => name.endsWith(suffix)) && statSync(path).isFile();
};

/** The names a migrate would store under `dir`: every regular file directly in it, sorted. */
export const vaultFiles = (dir: string): string[] =>
  existsSync(dir)
    ? readdirSync(dir)
        .filter((name) => migratable(join(dir, name)))
        .sort()
    : [];

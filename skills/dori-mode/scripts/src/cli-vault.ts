/** dori vault get|set|list|migrate: the Mac keychain as dori's one place for secrets (src/vault.ts). */
import { existsSync, readFileSync, readdirSync, renameSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  type Security,
  keychainVault,
  readSecretValue,
  realSecurity,
  vaultDir,
  writeSecret,
} from "../../../../src/vault.ts";
import { vaultFiles, vaultNames } from "../../../../src/vault-list.ts";
import { type Command, die } from "./cli-context.ts";
import type { DoriConfig } from "./config.ts";

/** The secrets directory next to the state dir (`~/.dori-superagent/state` -> `~/.dori-superagent/secrets`). */
export const secretsDir = (stateDir: string): string => join(dirname(stateDir), "secrets");

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const checkName = (raw: string | undefined): string => {
  const name = raw?.trim() ?? "";
  return NAME.test(name) ? name : die("--name must be 1-64 characters of letters, digits, dot, dash or underscore");
};

async function* stdinLines(): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let rest = "";
  for await (const chunk of Bun.stdin.stream()) {
    rest += decoder.decode(chunk, { stream: true });
    while (rest.includes("\n")) {
      const at = rest.indexOf("\n");
      yield rest.slice(0, at).replace(/\r$/, "");
      rest = rest.slice(at + 1);
    }
  }
  rest += decoder.decode();
  if (rest) yield rest.replace(/\r$/, "");
}

/** The new value: `--value V`, or `--value -` / no `--value` reads stdin's first line (a pipe never lands in a log). */
export const valueIn = async (value: string | undefined): Promise<string> => {
  if (value !== undefined && value !== "-") return value || die("a vault value cannot be empty");
  for await (const line of stdinLines()) return line || die("the value on stdin is empty");
  return die("no value on stdin");
};

/** Which scripts outside this repo open a `secrets/<name>`, so migrate does not strand a file they still read. */
export const outsideReaders = (dirs: readonly string[]): Record<string, string[]> => {
  const found: Record<string, string[]> = {};
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir, { withFileTypes: true })) {
      if (!file.isFile()) continue;
      let text: string;
      try {
        text = readFileSync(join(dir, file.name), "utf8");
      } catch {
        continue;
      }
      for (const match of text.matchAll(/secrets\/([A-Za-z0-9._-]+)/g)) {
        const name = match[1] ?? "";
        found[name] = [...(found[name] ?? []), join(dir, file.name)];
      }
    }
  }
  return found;
};

export type Plan = {
  readonly name: string;
  readonly path: string;
  readonly action: "store" | "same" | "conflict" | "keep" | "stay" | "empty" | "locked";
  readonly readers: readonly string[];
  /** The file's trimmed text as planned (store and same only): what goes in, and what must still be there to move. */
  readonly value?: string;
};

/** The file's trimmed text, or undefined when this user may not read it (a token locked to mode 000 on purpose). */
const readable = (path: string): string | undefined => {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return undefined;
  }
};

/**
 * What migrate would do with each file of `dir`: keep (--keep), stay (read outside the repo), locked, empty, store (not
 * in the keychain yet), same (the keychain already holds this value) or conflict (it holds another; nothing is overwritten).
 */
export const migratePlan = (
  dir: string,
  outside: Record<string, string[]>,
  keep: readonly string[],
  inKeychain: (name: string) => string | undefined,
): Plan[] =>
  vaultFiles(dir).map((name): Plan => {
    const path = join(dir, name);
    const readers = outside[name] ?? [];
    if (keep.includes(name)) return { name, path, action: "keep", readers };
    if (readers.length) return { name, path, action: "stay", readers };
    const value = readable(path);
    if (value === undefined) return { name, path, action: "locked", readers };
    if (!value) return { name, path, action: "empty", readers };
    const held = inKeychain(name);
    const action = held === undefined ? "store" : held === value ? "same" : "conflict";
    return { name, path, action, readers, value };
  });

export const moves = (p: Plan): boolean => p.action === "store" || p.action === "same";

/**
 * Moves one planned file: stores it (store), reads the keychain back, and only when it holds the planned value renames
 * the file to `.bak-vault`. A file that changed since the plan is left in place.
 */
export const migrateOne = (security: Security, p: Plan): string => {
  const value = p.value ?? "";
  if (readable(p.path) !== value) return die(`${p.path} changed since the plan; left in place, run migrate again`);
  if (p.action === "store") writeSecret(security, p.name, value);
  if (keychainVault(security, "darwin").get(`dori-${p.name}`) !== value)
    return die(`dori-${p.name} did not read back as stored; ${p.path} left in place`);
  renameSync(p.path, `${p.path}.bak-vault`);
  const word = p.action === "store" ? "VAULT_STORED" : "VAULT_ALREADY";
  return `${word} ${p.name}\t${value.length} chars\t${p.path}.bak-vault`;
};

export const describePlan = (p: Plan): string => {
  if (p.action === "keep") return `VAULT_KEEP ${p.name}\t--keep`;
  if (p.action === "stay") return `VAULT_STAY ${p.name}\tread by ${p.readers.join(", ")}`;
  if (p.action === "empty") return `VAULT_EMPTY ${p.name}\tleft in place`;
  if (p.action === "locked") return `VAULT_LOCKED ${p.name}\tnot readable, left in place`;
  if (p.action === "conflict")
    return `VAULT_CONFLICT ${p.name}\tthe keychain holds a different value; nothing overwritten, file left in place`;
  if (p.action === "same") return `VAULT_WOULD_RENAME ${p.name}\talready in the keychain with this value`;
  return `VAULT_WOULD_STORE ${p.name}\t${(p.value ?? "").length} chars`;
};

/** Where scripts that open `secrets/<name>` themselves live: the harness's bin and this repo's ops recipes. */
const DEFAULT_OUTSIDE = (stateDir: string): string[] => [
  join(dirname(stateDir), "bin"),
  join(import.meta.dir, "../../../../ops/recipes"),
];

export const runVault = async (cli: {
  readonly positionals: readonly string[];
  readonly opt: (name: string) => string | undefined;
  readonly values: Readonly<Record<string, unknown>>;
  readonly config: DoriConfig;
  readonly security?: Security;
}): Promise<void> => {
  const security = cli.security ?? realSecurity;
  const sub = cli.positionals[0];
  const dir = secretsDir(cli.config.stateDir);
  if (sub === "get") {
    const name = checkName(cli.positionals[1] ?? cli.opt("name"));
    const value = readSecretValue(dir, name);
    if (value === undefined) return die(`no secret "${name}" (keychain dori-${name}, or ${join(dir, name)})`);
    process.stdout.write(`${value}\n`);
    return;
  }
  if (sub === "set") {
    const name = checkName(cli.positionals[1] ?? cli.opt("name"));
    writeSecret(security, name, await valueIn(cli.opt("value")));
    console.log(`VAULT_SET dori-${name}`);
    return;
  }
  if (sub === "list") {
    const { names, unread } = vaultNames(security);
    const files = vaultFiles(dir);
    for (const name of [...new Set([...names, ...files])].sort()) {
      const where = [names.includes(name) ? "keychain" : "", files.includes(name) ? "file" : ""].filter(Boolean);
      console.log(`${name}\t${where.join("+") || "missing"}`);
    }
    if (unread) console.log(`VAULT_UNREAD ${unread}`);
    console.log(`VAULT_LIST ${names.length} keychain, ${files.length} file`);
    return;
  }
  if (sub === "migrate") {
    if (!existsSync(dir)) return die(`no secrets directory at ${dir}`);
    if (resolve(dir) !== vaultDir())
      return die(`${dir} is not the vault's directory (${vaultDir()}; DORI_VAULT_DIR changes it), nothing moved`);
    const outside = outsideReaders(
      cli
        .opt("outside")
        ?.split(",")
        .map((p) => p.trim())
        .filter(Boolean) ?? DEFAULT_OUTSIDE(cli.config.stateDir),
    );
    const keychain = keychainVault(security, "darwin");
    const keep = (cli.opt("keep") ?? "").split(",").filter(Boolean);
    const plan = migratePlan(dir, outside, keep, (name) => keychain.get(`dori-${name}`));
    const dryRun = cli.values["dry-run"] === true;
    for (const p of plan) console.log(dryRun || !moves(p) ? describePlan(p) : migrateOne(security, p));
    const stored = plan.filter(moves).length;
    console.log(
      dryRun ? `VAULT_DRY_RUN ${stored} of ${plan.length} would move` : `VAULT_MIGRATED ${stored} of ${plan.length}`,
    );
    return;
  }
  return die(
    "vault get <name> | set <name> [--value V|-] | list | migrate [--dry-run] [--outside DIR,..] [--keep N,..]",
  );
};

export const vaultCommands: Readonly<Record<string, Command>> = {
  vault: (cli) => runVault(cli),
};

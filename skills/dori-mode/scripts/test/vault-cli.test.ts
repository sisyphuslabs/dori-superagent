import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { run } from "../src/run.ts";

const cli = join(import.meta.dir, "../src/cli.ts");
const FAKE = "fake-value-9876";

/** A stand-in `security` (node): generic passwords in $FAKE_SYS_HOME/db.json, every invocation appended to calls.log. */
const securityScript = String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const home = process.env.FAKE_SYS_HOME;
const db = path.join(home, "db.json");
const load = () => (fs.existsSync(db) ? JSON.parse(fs.readFileSync(db, "utf8")) : {});
const save = (d) => fs.writeFileSync(db, JSON.stringify(d));
const args = process.argv.slice(2);
const log = (line) => fs.appendFileSync(path.join(home, "calls.log"), line + "\n");
if (args[0] === "-i") {
  const line = fs.readFileSync(0, "utf8").split("\n")[0];
  log("script " + line);
  if (process.env.FAKE_SYS_FAIL) { console.error("security: SecKeychainItemCreateFromContent: write failed"); process.exit(1); }
  const m = /^add-generic-password -U -a (\S+) -s (\S+) -T \/usr\/bin\/security -X ([0-9a-f]*)$/.exec(line);
  if (m && !process.env.FAKE_SYS_DROP) { const d = load(); d[m[2]] = { acct: m[1], value: Buffer.from(m[3], "hex").toString("utf8") }; save(d); }
  process.exit(0);
}
log("call " + args.join(" "));
const svce = args[args.indexOf("-s") + 1];
const acct = args[args.indexOf("-a") + 1];
if (args[0] === "find-generic-password") {
  const e = load()[svce];
  if (!e || (acct && e.acct !== acct)) { console.error("The specified item could not be found."); process.exit(44); }
  if (args.includes("-g")) console.error('password: "' + e.value + '"');
  else process.stdout.write(e.value + "\n");
  process.exit(0);
}
if (args[0] === "dump-keychain") {
  for (const [s, e] of Object.entries(load()))
    console.log('keychain: "/fake/login.keychain-db"\n    "svce"<blob>="' + s + '"\n    "acct"<blob>="' + e.acct + '"');
  process.exit(0);
}
process.exit(1);
`;

const rig = () => {
  const home = mkdtempSync(join(tmpdir(), "vault-cli-"));
  const sys = join(home, "sys");
  const bin = join(sys, "bin");
  const secrets = join(home, "secrets");
  mkdirSync(bin, { recursive: true });
  mkdirSync(secrets, { recursive: true });
  const security = join(bin, "security");
  writeFileSync(security, securityScript);
  chmodSync(security, 0o755);
  writeFileSync(join(home, "config.json"), JSON.stringify({ stateDir: join(home, "state"), hooks: {} }));
  const env = [
    `PATH=${bin}:${process.env["PATH"] ?? ""}`,
    `FAKE_SYS_HOME=${sys}`,
    `DORI_CONFIG=${join(home, "config.json")}`,
    `DORI_HOME=${home}`,
    `DORI_VAULT_DIR=${secrets}`,
    "DORI_VAULT=",
  ];
  const vault = async (args: string[], extra: string[] = []) =>
    run(["env", ...env, ...extra, process.execPath, cli, "vault", ...args], {
      timeoutMs: 20_000,
      preserveOutput: true,
    });
  const stored = (): Record<string, string> => {
    const file = join(sys, "db.json");
    if (!existsSync(file)) return {};
    const db = JSON.parse(readFileSync(file, "utf8")) as Record<string, { value: string }>;
    return Object.fromEntries(Object.entries(db).map(([k, v]) => [k, v.value]));
  };
  const put = (service: string, value: string): void =>
    writeFileSync(
      join(sys, "db.json"),
      JSON.stringify({
        ...JSON.parse(existsSync(join(sys, "db.json")) ? readFileSync(join(sys, "db.json"), "utf8") : "{}"),
        [service]: { acct: "dori", value },
      }),
    );
  return { home, secrets, sys, vault, stored, put };
};

test("migrate --dry-run names what it would move and moves nothing; migrate stores, then renames to .bak-vault", async () => {
  const r = rig();
  writeFileSync(join(r.secrets, "discord-token"), FAKE);
  writeFileSync(join(r.secrets, "empty-key"), "  \n");
  writeFileSync(join(r.secrets, "youtube-token.json"), '{"t":1}');

  const dry = await r.vault(["migrate", "--dry-run", "--outside", "/nonexistent"]);
  expect(dry.code).toBe(0);
  expect(dry.out).toContain(`VAULT_WOULD_STORE discord-token\t${FAKE.length} chars`);
  expect(dry.out).toContain("VAULT_EMPTY empty-key\tleft in place");
  expect(dry.out).toContain("VAULT_WOULD_STORE youtube-token.json\t7 chars");
  expect(dry.out).toContain("VAULT_DRY_RUN 2 of 3 would move");
  expect(dry.out).not.toContain(FAKE);
  expect(existsSync(join(r.secrets, "discord-token"))).toBe(true);
  expect(r.stored()).toEqual({});

  const migrated = await r.vault(["migrate", "--outside", "/nonexistent", "--keep", "empty-key,youtube-token.json"]);
  expect(migrated.code).toBe(0);
  expect(migrated.out).toContain("VAULT_STORED discord-token");
  expect(migrated.out).toContain("VAULT_KEEP empty-key");
  expect(migrated.out).toContain("VAULT_KEEP youtube-token.json");
  expect(migrated.out).toContain("VAULT_MIGRATED 1 of 3");
  expect(migrated.out).not.toContain(FAKE);
  expect(r.stored()).toEqual({ "dori-discord-token": FAKE });
  expect(existsSync(join(r.secrets, "discord-token"))).toBe(false);
  expect(readFileSync(join(r.secrets, "discord-token.bak-vault"), "utf8")).toBe(FAKE);
  expect(existsSync(join(r.secrets, "youtube-token.json"))).toBe(true);
});

test("a file that a script outside this repo opens stays where it is, and the script is named", async () => {
  const r = rig();
  writeFileSync(join(r.secrets, "discord-token"), FAKE);
  writeFileSync(join(r.secrets, "instinct-token"), `${FAKE}-2`);
  mkdirSync(join(r.home, "bin"), { recursive: true });
  writeFileSync(join(r.home, "bin", "discord-verify-once"), "cat $HOME/.dori-superagent/secrets/discord-token\n");

  const dry = await r.vault(["migrate", "--dry-run"]);
  expect(dry.out).toContain("VAULT_STAY discord-token\tread by");
  expect(dry.out).toContain("discord-verify-once");
  expect(dry.out).toContain("VAULT_WOULD_STORE instinct-token");

  const done = await r.vault(["migrate"]);
  expect(done.out).toContain("VAULT_MIGRATED 1 of 2");
  expect(existsSync(join(r.secrets, "discord-token"))).toBe(true);
  expect(existsSync(join(r.secrets, "instinct-token.bak-vault"))).toBe(true);
  expect(r.stored()).toEqual({ "dori-instinct-token": `${FAKE}-2` });
});

test("after a migrate the keychain answers for get and list, and the .bak-vault is never read as a secret", async () => {
  const r = rig();
  writeFileSync(join(r.secrets, "instinct-token"), FAKE);
  expect((await r.vault(["migrate", "--outside", "/nonexistent"])).code).toBe(0);

  const got = await r.vault(["get", "instinct-token"]);
  expect(got.code).toBe(0);
  expect(got.out).toBe(`${FAKE}\n`);
  expect(got.err).toBe("");

  const list = await r.vault(["list"]);
  expect(list.out).toContain("instinct-token\tkeychain");
  expect(list.out).toContain("VAULT_LIST 1 keychain, 0 file");
  expect(list.out).not.toContain(FAKE);

  const missing = await r.vault(["get", "nope"]);
  expect(missing.code).toBe(1);
  expect(missing.err).toContain('no secret "nope"');
});

test("set writes the keychain and get reads it back; a name that could reach a command line is refused", async () => {
  const r = rig();
  const set = await r.vault(["set", "cheapllm-key", "--value", FAKE]);
  expect(set.code).toBe(0);
  expect(set.out).toBe("VAULT_SET dori-cheapllm-key\n");
  expect(r.stored()).toEqual({ "dori-cheapllm-key": FAKE });
  const calls = readFileSync(join(r.sys, "calls.log"), "utf8");
  expect(calls).toContain("script add-generic-password -U -a dori -s dori-cheapllm-key -T /usr/bin/security -X ");
  expect(calls).not.toContain(FAKE);
  expect((await r.vault(["get", "cheapllm-key"])).out).toBe(`${FAKE}\n`);

  for (const bad of ["a b", "-x", "a;rm", ""]) expect((await r.vault(["get", bad])).code).toBe(1);
});

test("a file locked to mode 000 is named and left alone; the rest of the migrate goes on", async () => {
  const r = rig();
  writeFileSync(join(r.secrets, "cheapllm-key"), FAKE);
  writeFileSync(join(r.secrets, "instinct-token"), `${FAKE}-locked`);
  chmodSync(join(r.secrets, "instinct-token"), 0o000);

  const dry = await r.vault(["migrate", "--dry-run", "--outside", "/nonexistent"]);
  expect(dry.code).toBe(0);
  expect(dry.out).toContain("VAULT_LOCKED instinct-token\tnot readable, left in place");
  expect(dry.out).toContain("VAULT_DRY_RUN 1 of 2 would move");

  const done = await r.vault(["migrate", "--outside", "/nonexistent"]);
  expect(done.code).toBe(0);
  expect(done.out).toContain("VAULT_MIGRATED 1 of 2");
  expect(r.stored()).toEqual({ "dori-cheapllm-key": FAKE });
  expect(existsSync(join(r.secrets, "instinct-token"))).toBe(true);
  chmodSync(join(r.secrets, "instinct-token"), 0o600);
});

test("a value the keychain does not read back as stored leaves the file where it is", async () => {
  const r = rig();
  writeFileSync(join(r.secrets, "cheapllm-key"), FAKE);
  const done = await r.vault(["migrate", "--outside", "/nonexistent"], ["FAKE_SYS_DROP=1"]);
  expect(done.code).toBe(1);
  expect(done.err).toContain("dori-cheapllm-key did not read back as stored");
  expect(done.err).not.toContain(FAKE);
  expect(readFileSync(join(r.secrets, "cheapllm-key"), "utf8")).toBe(FAKE);
  expect(existsSync(join(r.secrets, "cheapllm-key.bak-vault"))).toBe(false);
});

test("migrate refuses a secrets directory that is not the vault's own", async () => {
  const r = rig();
  writeFileSync(join(r.secrets, "cheapllm-key"), FAKE);
  const done = await r.vault(["migrate"], [`DORI_VAULT_DIR=${join(r.home, "elsewhere")}`]);
  expect(done.code).toBe(1);
  expect(done.err).toContain("is not the vault's directory");
  expect(existsSync(join(r.secrets, "cheapllm-key"))).toBe(true);
  expect(r.stored()).toEqual({});
});

test("a value already in the keychain is only renamed; a different one is never overwritten", async () => {
  const r = rig();
  writeFileSync(join(r.secrets, "cheapllm-key"), FAKE);
  writeFileSync(join(r.secrets, "browser-hand.token"), `${FAKE}-old`);
  r.put("dori-cheapllm-key", FAKE);
  r.put("dori-browser-hand.token", `${FAKE}-new`);

  const dry = await r.vault(["migrate", "--dry-run", "--outside", "/nonexistent"]);
  expect(dry.out).toContain("VAULT_WOULD_RENAME cheapllm-key\talready in the keychain with this value");
  expect(dry.out).toContain("VAULT_CONFLICT browser-hand.token\tthe keychain holds a different value");
  expect(dry.out).toContain("VAULT_DRY_RUN 1 of 2 would move");

  const done = await r.vault(["migrate", "--outside", "/nonexistent"]);
  expect(done.code).toBe(0);
  expect(done.out).toContain("VAULT_ALREADY cheapllm-key");
  expect(done.out).toContain("VAULT_MIGRATED 1 of 2");
  expect(done.out).not.toContain(FAKE);
  expect(existsSync(join(r.secrets, "cheapllm-key.bak-vault"))).toBe(true);
  expect(readFileSync(join(r.secrets, "browser-hand.token"), "utf8")).toBe(`${FAKE}-old`);
  expect(r.stored()["dori-browser-hand.token"]).toBe(`${FAKE}-new`);
  expect(readFileSync(join(r.sys, "calls.log"), "utf8")).not.toContain("script ");
});

test("a store security refuses fails the command and leaves the file in place", async () => {
  const r = rig();
  writeFileSync(join(r.secrets, "cheapllm-key"), FAKE);
  const set = await r.vault(["set", "cheapllm-key", "--value", FAKE], ["FAKE_SYS_FAIL=1"]);
  expect(set.code).not.toBe(0);
  expect(set.err).toContain("security could not store dori-cheapllm-key");
  expect(set.err).not.toContain(FAKE);
  const done = await r.vault(["migrate", "--outside", "/nonexistent"], ["FAKE_SYS_FAIL=1"]);
  expect(done.code).not.toBe(0);
  expect(existsSync(join(r.secrets, "cheapllm-key"))).toBe(true);
  expect(r.stored()).toEqual({});
});

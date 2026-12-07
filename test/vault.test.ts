import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  type Security,
  hasSecret,
  keychainVault,
  parseFindPassword,
  readSecretValue,
  vaultDir,
  vaultOff,
  writeSecret,
} from "../src/vault.ts";
import { keychainItems, vaultFiles, vaultNames } from "../src/vault-list.ts";

import { fakeSecurity } from "./vault-fake.ts";
const FAKE = "fake-token-1234";

test("the keychain is read before the file, and the file is the fallback", () => {
  const dir = mkdtempSync(join(tmpdir(), "vault-"));
  writeFileSync(join(dir, "discord-token"), `${FAKE}-file\n`);
  expect(readSecretValue(dir, "discord-token", keychainVault(fakeSecurity(), "darwin"), dir)).toBe(`${FAKE}-file`);
  const stored = { "dori-discord-token": "from-keychain" };
  expect(readSecretValue(dir, "discord-token", keychainVault(fakeSecurity(stored), "darwin"), dir)).toBe(
    "from-keychain",
  );
  expect(readSecretValue(dir, "missing", keychainVault(fakeSecurity(), "darwin"), dir)).toBeUndefined();
  expect(readSecretValue(dir, "discord-token", keychainVault(fakeSecurity(stored), "linux"), dir)).toBe(`${FAKE}-file`);
});

test("a value goes to security -i as hex on stdin, never on a command line", () => {
  const stored: Record<string, string> = {};
  const security = fakeSecurity(stored);
  writeSecret(security, "cheapllm-key", FAKE);
  expect(stored["dori-cheapllm-key"]).toBe(FAKE);
  expect(security.lines).toHaveLength(1);
  expect(security.lines[0]).toContain(`-X ${Buffer.from(FAKE).toString("hex")}`);
  expect(security.calls).toEqual([]);
  expect(hasSecret(security, "cheapllm-key")).toBe(true);
  expect(hasSecret(security, "nope")).toBe(false);
  expect(() => writeSecret(security, "empty", "")).toThrow();
});

test("a -g answer is read as text or as the hex security uses for anything else", () => {
  expect(parseFindPassword(`password: "${FAKE}"\n`)).toBe(FAKE);
  expect(parseFindPassword(`password: 0x${Buffer.from("a\nb").toString("hex")}  "a\\012b"\n`)).toBe("a\nb");
  expect(parseFindPassword(`password: "${FAKE.replace("-", "\\134")}"\n`)).toBe(FAKE.replace("-", "\\"));
  expect(parseFindPassword("no password line")).toBeUndefined();
});

test("the keychain lists dori-* services and leaves other items alone", () => {
  const dump = [
    `keychain: "/x/login.keychain-db"`,
    `    0x00000007 <blob>="dori-discord-token"`,
    `    0x00000008 <blob>=<NULL>`,
    `    "acct"<blob>="dori"`,
    `    "desc"<blob>="a token"`,
    `    "svce"<blob>="dori-discord-token"`,
    `keychain: "/x/login.keychain-db"`,
    `    0x00000007 <blob>="com.apple.something"`,
    `    "acct"<blob>="dori"`,
    `    "svce"<blob>="com.apple.something"`,
    `keychain: "/x/login.keychain-db"`,
    `    0x00000007 <blob>="7B3C2F10-0A4D-4E5F-9A6B-1C2D3E4F5A6B"`,
    `    "acct"<blob>="dori"`,
    `    "svce"<blob>="7B3C2F10-0A4D-4E5F-9A6B-1C2D3E4F5A6B"`,
  ].join("\n");
  expect(keychainItems(dump)).toEqual([
    ["dori-discord-token", "dori"],
    ["com.apple.something", "dori"],
    ["7B3C2F10-0A4D-4E5F-9A6B-1C2D3E4F5A6B", "dori"],
  ]);
  const { names, unread } = vaultNames(fakeSecurity({ "dori-browser-bridge.token": "x", other: "y" }));
  expect(names).toEqual(["browser-bridge.token"]);
  expect(unread).toBe(0);
});

test("migrate sees regular files only, never a backup or a half-written temp", () => {
  const dir = mkdtempSync(join(tmpdir(), "vault-"));
  mkdirSync(join(dir, "nested"));
  for (const name of ["b-key", "a-key.bak-vault", "c.tmp", "youtube-token.json", "nested"])
    if (name !== "nested") writeFileSync(join(dir, name), "x");
  expect(vaultFiles(dir)).toEqual(["b-key", "youtube-token.json"]);
  expect(vaultFiles(join(dir, "absent"))).toEqual([]);
});

test("only the vault's own directory asks the keychain; another home's copy reads its own file", () => {
  const home = mkdtempSync(join(tmpdir(), "vault-home-"));
  const far = mkdtempSync(join(tmpdir(), "vault-far-"));
  writeFileSync(join(far, "discord-token"), `${FAKE}-far`);
  const security = fakeSecurity({ "dori-discord-token": "default-home-value" });
  expect(readSecretValue(far, "discord-token", keychainVault(security, "darwin"), home)).toBe(`${FAKE}-far`);
  expect(security.calls).toEqual([]);
  expect(readSecretValue(home, "discord-token", keychainVault(security, "darwin"), home)).toBe("default-home-value");
  expect(vaultDir({ DORI_VAULT_DIR: far })).toBe(far);
});

test("a keychain that holds the item but will not hand it over is never read as absent", () => {
  const dir = mkdtempSync(join(tmpdir(), "vault-"));
  const denied: Security = {
    call: () => ({ code: 51, out: "", err: "User interaction is not allowed." }),
    script: () => ({ code: 0, out: "", err: "" }),
  };
  expect(() => readSecretValue(dir, "mac-password.key", keychainVault(denied, "darwin"), dir)).toThrow(
    "the keychain did not hand over dori-mac-password.key (security exit 51)",
  );
  writeFileSync(join(dir, "mac-password.key"), `${FAKE}-file`);
  expect(readSecretValue(dir, "mac-password.key", keychainVault(denied, "darwin"), dir)).toBe(`${FAKE}-file`);
});

test("DORI_VAULT=off, 0, false or no keeps reads to the files", () => {
  for (const v of ["off", "OFF", "0", "false", "no"]) expect(vaultOff({ DORI_VAULT: v })).toBe(true);
  for (const v of ["", "on", undefined]) expect(vaultOff({ DORI_VAULT: v })).toBe(false);
});

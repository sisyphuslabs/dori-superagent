import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  cachedVault,
  type Security,
  keychainVault,
  parseFindPassword,
  readSecretPath,
  readSecretValue,
  secretCandidates,
  writeSecret,
  writeSecretOnce,
} from "../src/vault.ts";
import { keychainItems, vaultNames } from "../src/vault-list.ts";

import { fakeSecurity } from "./vault-fake.ts";
const FAKE = "fake-token-1234";

test("a found value is kept for the ttl, a miss is asked again, and a rotated value shows after the ttl", () => {
  let t = 0;
  const stored: Record<string, string> = { "dori-a": "one" };
  const security = fakeSecurity(stored);
  const vault = cachedVault(keychainVault(security, "darwin"), 60_000, () => t);
  expect(vault.get("dori-a")).toBe("one");
  stored["dori-a"] = "two";
  t = 59_000;
  expect(vault.get("dori-a")).toBe("one");
  t = 60_000;
  expect(vault.get("dori-a")).toBe("two");
  expect(vault.get("dori-b")).toBeUndefined();
  stored["dori-b"] = "late";
  expect(vault.get("dori-b")).toBe("late");
  expect(security.calls.filter((c) => c.includes("dori-a"))).toHaveLength(2);
});

test("a name that could break the security -i line is refused before anything is sent", () => {
  const security = fakeSecurity();
  for (const bad of ["a b", "a\nb", "-x", "", "a;b"]) expect(() => writeSecret(security, bad, FAKE)).toThrow();
  expect(security.lines).toEqual([]);
});

test("a token file named by any path is that same file (the live-eval discordTokenFile setting)", () => {
  const home = mkdtempSync(join(tmpdir(), "vault-home-"));
  const far = mkdtempSync(join(tmpdir(), "vault-far-"));
  writeFileSync(join(far, "tok"), `${FAKE}-custom\n`);
  const security = fakeSecurity({ "dori-tok": "keychain-value" });
  expect(readSecretPath(join(far, "tok"), keychainVault(security, "darwin"), home)).toBe(`${FAKE}-custom`);
  expect(security.calls).toEqual([]);
  writeFileSync(join(home, "tok"), "stale-file");
  expect(readSecretPath(join(home, "tok"), keychainVault(security, "darwin"), home)).toBe("keychain-value");
});

test("names that share a beginning are separate items: security -s matches the whole service", () => {
  const dir = mkdtempSync(join(tmpdir(), "vault-"));
  const stored = {
    "dori-discord-token": "a",
    "dori-discord-insta-token": "b",
    "dori-browser-bridge.token": "c",
    "dori-browser-hand.token": "d",
  };
  const vault = keychainVault(fakeSecurity(stored), "darwin");
  expect(readSecretValue(dir, "discord-token", vault, dir)).toBe("a");
  expect(readSecretValue(dir, "discord-insta-token", vault, dir)).toBe("b");
  expect(readSecretValue(dir, "browser-bridge.token", vault, dir)).toBe("c");
  expect(readSecretValue(dir, "browser-hand.token", vault, dir)).toBe("d");
  expect(readSecretValue(dir, "instinct-token", vault, dir)).toBeUndefined();
});

test("a new secret file is made once: a second first run keeps the first value", () => {
  const dir = mkdtempSync(join(tmpdir(), "vault-"));
  const f = join(dir, "sub", "browser-bridge.token");
  expect(writeSecretOnce(f, "first")).toBe(true);
  expect(writeSecretOnce(f, "second")).toBe(false);
  expect(readFileSync(f, "utf8")).toBe("first");
  expect(statSync(f).mode & 0o777).toBe(0o600);
});

test("security -g's real stderr (macOS, captured with fake values) parses, quoted and hex, at column 0 or indented", () => {
  // Captured 2026-12-07 on this Mac: `security find-generic-password -a dori -s dori-fmt-selftest -g 2>&1 >/dev/null`.
  const quoted =
    'keychain: "/Users/x/Library/Keychains/login.keychain-db"\nclass: "genp"\nattributes:\n    "svce"<blob>="dori-fmt-selftest"\npassword: "fake-abc"\n';
  const hex = 'password: 0x66616B6501EAB080  "fake\\001\\352\\260\\200"\n';
  expect(parseFindPassword(quoted)).toBe("fake-abc");
  expect(parseFindPassword(hex)).toBe("fake\u0001가");
  expect(parseFindPassword('    password: "fake-abc"\n')).toBe("fake-abc");
  expect(parseFindPassword(`    ${hex}`)).toBe("fake\u0001가");
});

test("a refusal is kept for the ttl too: a keychain that wants the screen costs one wait, not one per read", () => {
  let t = 0;
  let asked = 0;
  const denied: Security = {
    call: () => {
      asked += 1;
      return { code: 51, out: "", err: "User interaction is not allowed." };
    },
    script: () => ({ code: 0, out: "", err: "" }),
  };
  const vault = cachedVault(keychainVault(denied, "darwin"), 60_000, () => t);
  expect(() => vault.get("dori-a")).toThrow("security exit 51");
  expect(() => vault.get("dori-a")).toThrow("security exit 51");
  expect(asked).toBe(1);
  t = 60_000;
  expect(() => vault.get("dori-a")).toThrow();
  expect(asked).toBe(2);
});

test("the Cue guard's candidates are the file and the keychain both; a refused keychain still leaves the file", () => {
  const dir = mkdtempSync(join(tmpdir(), "vault-"));
  writeFileSync(join(dir, "discord-token"), "file-value");
  const both = keychainVault(fakeSecurity({ "dori-discord-token": "keychain-value" }), "darwin");
  expect(secretCandidates(join(dir, "discord-token"), both, dir).sort()).toEqual(["file-value", "keychain-value"]);
  const denied: Security = {
    call: () => ({ code: 51, out: "", err: "" }),
    script: () => ({ code: 0, out: "", err: "" }),
  };
  expect(secretCandidates(join(dir, "discord-token"), keychainVault(denied, "darwin"), dir)).toEqual(["file-value"]);
  expect(secretCandidates(join(dir, "nope"), both, dir)).toEqual([]);
});

test("list reads only service and account: a dump with a password line never yields the value", () => {
  const dump = [
    'keychain: "/x/login.keychain-db"',
    '    "acct"<blob>="dori"',
    '    "svce"<blob>="dori-cheapllm-key"',
    `password: "${FAKE}"`,
    `data:\n"${FAKE}"`,
  ].join("\n");
  const security: Security = {
    call: () => ({ code: 0, out: dump, err: "" }),
    script: () => ({ code: 0, out: "", err: "" }),
  };
  const listed = vaultNames(security);
  expect(listed.names).toEqual(["cheapllm-key"]);
  expect(JSON.stringify(listed)).not.toContain(FAKE);
  expect(JSON.stringify(keychainItems(dump))).not.toContain(FAKE);
});

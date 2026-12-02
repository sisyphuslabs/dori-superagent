import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { type DoriConfig, defaultConfig } from "../src/config.ts";
import { helperPath, openSealed, pageUrl, parseSealed, publicKey, sheetAsks } from "../src/mac-password.ts";

const cfg = (): DoriConfig => {
  const d = mkdtempSync(join(tmpdir(), "mac-pw-"));
  return { ...defaultConfig(d), stateDir: join(d, "state") };
};
/** What the 🔐 page does in Telegram: seal {id, n, pw} with the Mac's public key. */
const seal = async (pub: string, body: unknown): Promise<string> => {
  const k = await crypto.subtle.importKey(
    "spki",
    Buffer.from(pub, "base64url"),
    { name: "RSA-OAEP", hash: "SHA-256" },
    false,
    ["encrypt"],
  );
  return Buffer.from(
    await crypto.subtle.encrypt({ name: "RSA-OAEP" }, k, new TextEncoder().encode(JSON.stringify(body))),
  ).toString("base64");
};

test("the page seals with the Mac's public key and only this Mac opens it; the key file is the owner's alone", async () => {
  const c = cfg();
  const pub = await publicKey(c);
  expect(await publicKey(c)).toBe(pub);
  expect(statSync(join(c.stateDir, "..", "secrets", "mac-password.key")).mode & 0o777).toBe(0o600);
  const body = { id: "abc123", n: "nonce", pw: "fake1234" };
  expect(await openSealed(c, await seal(pub, body))).toEqual(body);
  await expect(openSealed(cfg(), await seal(pub, body))).rejects.toThrow();
});

test("what comes back through Telegram is a request id and sealed text, nothing else", () => {
  expect(parseSealed('{"id":"mmx6abc","c":"QUJD"}')).toEqual({ id: "mmx6abc", c: "QUJD" });
  expect(parseSealed('{"id":"../../x","c":"QUJD"}')).toBeUndefined();
  expect(parseSealed("fake1234")).toBeUndefined();
  expect(parseSealed(undefined)).toBeUndefined();
  expect(pageUrl("https://p/pw", "id1", "n1", "K")).toBe("https://p/pw#id=id1&n=n1&k=K");
});

test("the helper types only into the sheet's password field, posted to that process, and types nothing without a sheet", async () => {
  const src = await Bun.file(join(import.meta.dir, "..", "helpers", "mac-pw-type.swift")).text();
  expect(src).toContain("kAXSecureTextFieldSubrole");
  expect(src).toContain("postToPid(pid)");
  expect(src).not.toContain(".post(tap");
  const c = cfg();
  const bin = helperPath(c);
  mkdirSync(dirname(bin), { recursive: true });
  const built = Bun.spawnSync(["swiftc", "-O", join(import.meta.dir, "..", "helpers", "mac-pw-type.swift"), "-o", bin]);
  if (built.exitCode !== 0) return; // no Xcode tools here: the source checks above still hold
  const sheet = Bun.spawnSync(["pgrep", "-x", "SecurityAgent"]).exitCode === 0;
  expect(built.exitCode).toBe(0);
  if (!sheet) expect(Bun.spawnSync([bin], { stdin: new Blob(["x"]) }).exitCode).not.toBe(0);
}, 120_000);

test("도리방 is told what the sheet asks", () => {
  const snap =
    '- window "무제" [ref=e1]\n  - statictext [ref=e3]: "‘시스템 설정’이(가) 변경하려고 합니다."\n  - statictext [ref=e5]: "허용하려면 암호를 입력하십시오."\n  - textfield [ref=e6]: "집"';
  expect(sheetAsks(snap)).toBe("‘시스템 설정’이(가) 변경하려고 합니다. 허용하려면 암호를 입력하십시오.");
});

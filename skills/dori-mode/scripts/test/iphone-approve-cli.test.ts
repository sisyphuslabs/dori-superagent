import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanHomes, homes } from "./iphone-fakes.ts";

afterEach(cleanHomes);

const CLI = join(import.meta.dir, "..", "src", "cli.ts");
const PRELOAD = join(import.meta.dir, "fixtures", "iphone", "fake-telegram.ts");

/** A real `dori approve iphone` process on a temp state dir, its Telegram answered by the preload. */
const setup = (bot = true) => {
  const home = mkdtempSync(join(tmpdir(), "dori-iphone-cli-"));
  homes.push(home);
  const token = join(home, "tok-iphone-cli-test");
  writeFileSync(token, "000:FAKE", { mode: 0o600 });
  const config = join(home, "config.json");
  const dorichat = bot ? { tokenFile: token, ownerId: 1, chatId: 1 } : {};
  writeFileSync(config, JSON.stringify({ stateDir: join(home, "state"), dorichat }));
  const shot = join(home, "screen.png");
  writeFileSync(shot, "PNG", { mode: 0o600 });
  const log = join(home, "tg.log");
  const run = (...args: string[]) =>
    Bun.spawn(["bun", "--preload", PRELOAD, CLI, "approve", ...args], {
      env: { ...process.env, DORI_CONFIG: config, FAKE_TG_LOG: log },
      stdout: "pipe",
      stderr: "pipe",
    });
  return { home, shot, log, run, pending: join(home, "state", "iphone", "pending") };
};

test("no 도리방 bot, or a malformed call, is exit 1 and the hand's photo is still removed", async () => {
  const none = setup(false);
  const a = none.run("iphone", "--kind=결제", "--target=결제 버튼", `--shot=${none.shot}`);
  expect(await a.exited).toBe(1);
  expect(existsSync(none.shot)).toBe(false);
  const w = setup();
  for (const args of [
    ["iphone", "--kind=결제", "결제 버튼"],
    ["iphone", "결제"],
    ["android", "결제", "x"],
  ]) {
    const p = w.run(...args);
    expect(await p.exited).toBe(1);
    expect(await new Response(p.stderr).text()).toContain("IPHONE_REFUSED");
  }
});

test("SIGTERM while waiting for 도리방 is exit 1 at once, and the hold is gone", async () => {
  const w = setup();
  const p = w.run("iphone", "결제", "결제 버튼");
  const reader = p.stdout.getReader();
  let out = "";
  while (!out.includes("IPHONE_APPROVE_HELD")) {
    const { value, done } = await reader.read();
    if (done) break;
    out += new TextDecoder().decode(value);
  }
  expect(readdirSync(w.pending)).toHaveLength(1);
  expect(readFileSync(w.log, "utf8")).toContain("ip:go:");
  const started = Date.now();
  p.kill("SIGTERM");
  expect(await p.exited).toBe(1);
  expect(Date.now() - started).toBeLessThan(1_500);
  expect(readdirSync(w.pending)).toEqual([]);
});

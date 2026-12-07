/** The iPhone approval's world for tests: a temp state dir, 도리방's real listener on a fake Telegram, a recording bot. */
import { expect } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handle } from "../src/cli-dorichat.ts";
import type { DoriConfig } from "../src/config.ts";
import type { DorichatConfig } from "../src/dorichat-bot.ts";
import { type ApproveDeps, iphoneDecided, iphonePending } from "../src/iphone-approve.ts";
import type { HttpRequest } from "../src/messenger/http.ts";
import { Telegram } from "../src/messenger/telegram.ts";
import { fakeClock } from "./fakes.ts";

export const homes: string[] = [];
export const cleanHomes = (): void => {
  for (const d of homes.splice(0)) rmSync(d, { recursive: true, force: true });
};

export const world = () => {
  const home = mkdtempSync(join(tmpdir(), "dori-iphone-test-"));
  homes.push(home);
  const config = { stateDir: join(home, "state"), incidents: { harness: ["true"] } } as unknown as DoriConfig;
  const shot = join(home, "screen.png");
  writeFileSync(shot, "PNG", { mode: 0o600 });
  return { home, config, shot };
};

const cfg = { ownerId: 1, chatId: 1 } as unknown as DorichatConfig;

/** 도리방 as the listener sees it: a fake Telegram whose answers are recorded. */
export const listener = () => {
  const answers: string[] = [];
  const tg = new Telegram(
    async (req: HttpRequest) => {
      const p = JSON.parse(String(req.body ?? "{}")) as { text?: string };
      if (req.url.endsWith("answerCallbackQuery")) answers.push(String(p.text));
      return { status: 200, headers: {}, body: JSON.stringify({ ok: true, result: true }) };
    },
    fakeClock(0),
    "token",
  );
  return { tg, answers };
};

export const press = (config: DoriConfig, tg: Telegram, data: string, from = 1) =>
  handle(config, tg, cfg, {
    update_id: 1,
    callback_query: { id: "cb", from: { id: from }, data, message: { chat: { id: 1 }, message_id: 9 } },
  });

export const empty = (config: DoriConfig) => {
  expect(readdirSync(iphonePending(config))).toEqual([]);
  expect(readdirSync(iphoneDecided(config))).toEqual([]);
};

export type Sent = { text: string; markup?: unknown };
export const bot = (onTick: (sent: Sent[], tick: number) => Promise<void> = async () => {}) => {
  const sent: Sent[] = [];
  const photos: string[] = [];
  const cleared: number[] = [];
  let tick = 0;
  const deps: ApproveDeps = {
    say: async (text, markup) => {
      sent.push({ text, ...(markup ? { markup } : {}) });
      return 40 + sent.length;
    },
    photo: async (_b, filename, caption) => void photos.push(`${filename} ${caption}`),
    clear: async (id) => void cleared.push(id),
    sleep: async () => onTick(sent, ++tick),
    waitMs: 10_000,
    tickMs: 1_000,
  };
  return { deps, sent, photos, cleared };
};

export const idOf = (sent: Sent[]): string => /\((m[0-9a-z]+)\)/.exec(sent[0]?.text ?? "")?.[1] ?? "";

export const quietly = async <T>(f: () => Promise<T>): Promise<T> => {
  const said = console.log;
  console.log = () => {};
  try {
    return await f();
  } finally {
    console.log = said;
  }
};

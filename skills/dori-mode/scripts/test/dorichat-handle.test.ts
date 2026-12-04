import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handle } from "../src/cli-dorichat.ts";
import type { DoriConfig } from "../src/config.ts";
import type { DorichatConfig } from "../src/dorichat-bot.ts";
import type { Http, HttpRequest, HttpResponse } from "../src/messenger/http.ts";
import { Telegram } from "../src/messenger/telegram.ts";
import { fakeClock } from "./fakes.ts";

const homes: string[] = [];
afterEach(() => {
  for (const d of homes.splice(0)) rmSync(d, { recursive: true, force: true });
});

type Call = { method: string; params: Record<string, unknown> };

const ok = (result: unknown): HttpResponse => ({
  status: 200,
  headers: {},
  body: JSON.stringify({ ok: true, result }),
});

const refused = (description: string): HttpResponse => ({
  status: 400,
  headers: {},
  body: JSON.stringify({ ok: false, error_code: 400, description }),
});

const NOT_FOUND = "Bad Request: message to edit not found";

const realTelegramRecording = (markup: () => HttpResponse) => {
  const calls: Call[] = [];
  const http: Http = async (req: HttpRequest) => {
    const method = req.url.split("/").pop() ?? "";
    calls.push({ method, params: JSON.parse(String(req.body ?? "{}")) as Record<string, unknown> });
    if (method === "sendMessage") return ok({ message_id: 10 + calls.length });
    return method === "editMessageReplyMarkup" ? markup() : ok(true);
  };
  return { tg: new Telegram(http, fakeClock(0), "token"), calls, methods: () => calls.map((c) => c.method) };
};

const world = () => {
  const home = mkdtempSync(join(tmpdir(), "dorichat-test-"));
  homes.push(home);
  const stateDir = join(home, "state");
  const fixDir = join(stateDir, "fixer");
  mkdirSync(fixDir, { recursive: true });
  const config = {
    stateDir,
    incidents: { harness: ["true"] },
    fixer: { dir: fixDir, home, live: join(home, "live"), repo: "vpffl5854-alt/dori-superagent" },
  } as unknown as DoriConfig;
  return { home, stateDir, fixDir, config };
};

const cfg = { ownerId: 1, chatId: 1 } as unknown as DorichatConfig;

const KEY = "fix-self-20261204";

const buttons = (ids: readonly string[]) => ({
  inline_keyboard: ids.map((id) => [
    { text: "진행", callback_data: `bl:go:${id}` },
    { text: "버리기", callback_data: `bl:drop:${id}` },
  ]),
});

const fixPress = (messageId = 55) => ({
  update_id: 1,
  callback_query: {
    id: "cb1",
    from: { id: 1 },
    data: `fx:drop:${KEY}`,
    message: { chat: { id: 1 }, message_id: messageId, reply_markup: { inline_keyboard: [] } },
  },
});

const approvalPress = (action: "go" | "drop", messageId = 66) => ({
  update_id: 2,
  callback_query: {
    id: "cb2",
    from: { id: 1 },
    data: `bl:${action}:${KEY}`,
    message: { chat: { id: 1 }, message_id: messageId, reply_markup: buttons([KEY, "fix-self-20261205"]) },
  },
});

const quietly = async (f: () => Promise<unknown>): Promise<{ thrown: unknown; logged: string[] }> => {
  const logged: string[] = [];
  const said = console.log;
  console.log = (line?: unknown) => void logged.push(String(line));
  const thrown = await f().catch((e: unknown) => e);
  console.log = said;
  return { thrown, logged };
};

const ORDER = ["answerCallbackQuery", "sendMessage", "editMessageReplyMarkup"];

test("a decided fix answers the owner before its buttons are cleared, through the real Telegram client", async () => {
  const { config } = world();
  const { tg, calls, methods } = realTelegramRecording(() => refused(NOT_FOUND));
  const { thrown } = await quietly(() => handle(config, tg, cfg, fixPress()));
  expect(thrown).toBeUndefined();
  expect(methods()).toEqual(ORDER);
  expect(String(calls[1]?.params["text"])).toContain(KEY);
  expect(calls[2]?.params).toMatchObject({ chat_id: 1, message_id: 55, reply_markup: { inline_keyboard: [] } });
});

test("a keyboard edit that changed nothing is already what was asked, not a failure to report", async () => {
  const { config } = world();
  const { tg, methods } = realTelegramRecording(() =>
    refused(
      "Bad Request: message is not modified: specified new message content and reply markup are exactly the same as a current content and reply markup of the message",
    ),
  );
  const { thrown, logged } = await quietly(() => handle(config, tg, cfg, fixPress()));
  expect(thrown).toBeUndefined();
  expect(methods()).toEqual(ORDER);
  expect(logged.some((l) => l.startsWith("MARKUP_ERROR"))).toBe(false);
});

for (const action of ["go", "drop"] as const)
  test(`an approval (${action}) whose keyboard edit is refused still answers, and the answer goes first`, async () => {
    const { config } = world();
    const { tg, calls, methods } = realTelegramRecording(() => refused(NOT_FOUND));
    const { thrown, logged } = await quietly(() => handle(config, tg, cfg, approvalPress(action)));
    expect(thrown).toBeUndefined();
    expect(methods()).toEqual(ORDER);
    expect(String(calls[1]?.params["text"])).toContain(KEY);
    expect(logged.some((l) => l.startsWith("MARKUP_ERROR 66"))).toBe(true);
  });

test("the pressed item's row goes and the item's other buttons stay", async () => {
  const { config } = world();
  const { tg, calls, methods } = realTelegramRecording(() => ok(true));
  const { thrown } = await quietly(() => handle(config, tg, cfg, approvalPress("go")));
  expect(thrown).toBeUndefined();
  expect(methods()).toEqual(ORDER);
  expect(calls[2]?.params).toEqual({
    chat_id: 1,
    message_id: 66,
    reply_markup: { inline_keyboard: buttons(["fix-self-20261205"]).inline_keyboard },
  });
});

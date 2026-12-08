import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { BrowserCmd, BrowserResult } from "../src/browser-bridge.ts";
import type { DoriConfig } from "../src/config.ts";
import { parseAct, prompt } from "../src/mac-brain.ts";
import { markSolved, waitCaptcha } from "../src/mac-jobs.ts";
import { type MacTask, parseMacPress } from "../src/mac.ts";
import { doWeb, pressAgain, type WebPage, webView } from "../src/mac-web.ts";

const page = (over: Partial<WebPage> = {}): WebPage => ({
  url: "https://shop.example/cart",
  title: "장바구니",
  login: false,
  captcha: false,
  items: [
    { ref: "e1", kind: "input:search", label: "검색" },
    { ref: "e2", kind: "textarea", label: "댓글" },
    { ref: "e3", kind: "button", label: "결제하기" },
    { ref: "e4", kind: "a", label: "다음 쪽", href: "https://shop.example/2" },
    { ref: "e5", kind: "input:password", label: "비밀번호" },
  ],
  text: "담은 상품 1개",
  ...over,
});

const fake = (answer: (c: BrowserCmd) => BrowserResult = () => ({ ok: true })) => {
  const sent: BrowserCmd[] = [];
  return {
    sent,
    browser: async (c: BrowserCmd) => {
      sent.push(c);
      return answer(c);
    },
  };
};

test("a web action is read from the model's answer; a bad url, ref or op is no action", () => {
  expect(parseAct('{"do":"web","op":"open","url":"news.hada.io"}')).toEqual({
    do: "web",
    op: "open",
    url: "https://news.hada.io",
  });
  expect(parseAct('{"do":"web","op":"type","ref":"e1","text":"bun","submit":true}')).toEqual({
    do: "web",
    op: "type",
    ref: "e1",
    text: "bun",
    submit: true,
  });
  expect(parseAct('{"do":"web","op":"click","ref":"e4"}')).toEqual({ do: "web", op: "click", ref: "e4" });
  expect(parseAct('{"do":"web","op":"open","url":"x-apple.systempreferences:com.apple.x"}')).toBeUndefined();
  expect(parseAct('{"do":"web","op":"click","ref":"버튼"}')).toBeUndefined();
  expect(parseAct('{"do":"web","op":"eval","url":"https://a.b"}')).toBeUndefined();
});

test("after a web action the question shows the tab's page instead of an app", () => {
  const q = prompt(
    "장바구니 보기",
    ["Safari"],
    "Safari",
    '- button "앱 버튼"',
    "파일 > 신규",
    [],
    [],
    [],
    [],
    webView(page()),
  );
  expect(q).toContain("Web page in this task's Safari tab");
  expect(q).toContain('- button "결제하기" [e3]');
  expect(q).toContain('- a "다음 쪽" [e4] -> https://shop.example/2');
  expect(q).not.toContain("앱 버튼");
  expect(q).not.toContain("파일 > 신규");
});

test("a task opens its own tab behind the owner's and touches no other tab", async () => {
  const f = fake((c) => (c.op === "open" ? { ok: true, data: { tabId: 42 } } : { ok: true }));
  const base = { browser: f.browser, hold: async () => undefined, stopped: () => false };
  const opened = await doWeb({ do: "web", op: "open", url: "https://shop.example" }, base);
  expect(opened).toEqual({ ok: true, result: "사파리 뒤쪽 탭에 열었음", tab: 42 });
  expect(f.sent[0]).toEqual({ op: "open", args: { url: "https://shop.example", active: false } });
  const noTab = await doWeb({ do: "web", op: "click", ref: "e4" }, base);
  expect(noTab.ok).toBe(false);
  expect(f.sent).toHaveLength(1);
  expect((await doWeb({ do: "web", op: "click", ref: "e4" }, { ...base, tab: 42, page: page() })).ok).toBe(true);
  expect(f.sent[1]).toEqual({ op: "click", args: { tabId: 42, ref: "e4" } });
});

test("only a search box is submitted from typing; a password field is never typed", async () => {
  const f = fake();
  const c = { browser: f.browser, hold: async () => undefined, stopped: () => false, tab: 7, page: page() };
  expect((await doWeb({ do: "web", op: "type", ref: "e1", text: "bun", submit: true }, c)).ok).toBe(true);
  expect(f.sent.find((x) => x.op === "type")).toEqual({
    op: "type",
    args: { tabId: 7, ref: "e1", text: "bun", submit: true },
  });
  const chat = await doWeb({ do: "web", op: "type", ref: "e2", text: "좋아요", submit: true }, c);
  expect(chat.ok).toBe(false);
  expect(chat.result).toContain("검색 칸이 아니면");
  expect((await doWeb({ do: "web", op: "type", ref: "e5", text: "x" }, c)).ok).toBe(false);
  expect((await doWeb({ do: "web", op: "type", ref: "e9", text: "x" }, c)).result).toContain("없어요");
  expect(f.sent).toHaveLength(1);
});

test("a pay/delete/post press on a page is held for 도리방 and not pressed", async () => {
  const f = fake();
  const held: MacTask[] = [];
  const r = await doWeb(
    { do: "web", op: "click", ref: "e3" },
    { browser: f.browser, hold: async (t) => void held.push(t), stopped: () => false, tab: 7, page: page() },
  );
  expect(r.end?.held).toBe(true);
  expect(f.sent).toHaveLength(0);
  expect(held).toEqual([
    {
      app: "Safari",
      steps: ["결제하기"],
      web: { tabId: 7, url: "https://shop.example/cart", label: "결제하기", kind: "button" },
    },
  ]);
});

test("after 진행 the held press is found again by its label on the same page; a changed page is left alone", async () => {
  const again = page({ items: [{ ref: "e8", kind: "button", label: "결제하기" }] });
  const f = fake((c) => (c.op === "snapshot" ? { ok: true, data: again } : { ok: true }));
  const w = { tabId: 7, url: "https://shop.example/cart#top", label: "결제하기", kind: "button" };
  expect(await pressAgain(f.browser, w)).toEqual({ ok: true, note: '"결제하기" 눌렀어요' });
  expect(f.sent[1]).toEqual({ op: "click", args: { tabId: 7, ref: "e8" } });
  const moved = fake(() => ({ ok: true, data: page({ url: "https://shop.example/done" }) }));
  expect((await pressAgain(moved.browser, w)).ok).toBe(false);
  expect(moved.sent.some((c) => c.op === "click")).toBe(false);
});

const config = (): DoriConfig => ({ stateDir: mkdtempSync(join(tmpdir(), "mac-web-")) }) as unknown as DoriConfig;

test("a captcha waits for the owner: 풀었어 is a button, and the task goes on once the page shows none", async () => {
  const said: { text: string; markup?: unknown }[] = [];
  let up = 3;
  const ok = await waitCaptcha(config(), "https://a.b", async () => --up > 0, {
    say: async (text, markup) => void said.push({ text, ...(markup ? { markup } : {}) }),
    tickMs: 1,
    sleep: async () => undefined,
  });
  expect(ok).toBe(true);
  expect(said[0]?.text).toContain("캡챠");
  const markup = said[0]?.markup as { inline_keyboard: { callback_data: string }[][] } | undefined;
  const data = markup?.inline_keyboard[0]?.[0]?.callback_data;
  expect(parseMacPress(data)?.action).toBe("solved");
  expect(said.at(-1)?.text).toContain("풀렸어요");
});

test("풀었어 pressed while the captcha is still there says so once; an unsolved one gives up in time", async () => {
  const c = config();
  const said: string[] = [];
  let id = "";
  const ok = await waitCaptcha(c, "https://a.b", async () => true, {
    say: async (text, markup) => {
      said.push(text);
      const cb = (markup as { inline_keyboard?: { callback_data: string }[][] } | undefined)?.inline_keyboard?.[0]?.[0];
      if (cb) id = parseMacPress(cb.callback_data)?.id ?? "";
    },
    waitMs: 5,
    tickMs: 1,
    sleep: async () => void (id && markSolved(c, id)),
  });
  expect(ok).toBe(false);
  expect(said.filter((t) => t.includes("아직"))).toHaveLength(1);
  expect(said.at(-1)).toContain("멈췄어요");
});

import { expect, test } from "bun:test";

import type { BrowserCmd, BrowserResult } from "../src/browser-bridge.ts";
import { codeAgain } from "../src/mac-code.ts";
import type { SmsRange } from "../src/sms.ts";

type Item = { ref: string; kind: string; label: string; filled?: boolean };
const pageOf = (items: Item[]) => ({
  url: "https://nid.naver.com/verify",
  title: "인증번호 입력",
  login: false,
  captcha: false,
  items,
  text: "",
});

const safari = (snapshots: ReturnType<typeof pageOf>[]) => {
  const sent: BrowserCmd[] = [];
  const browser = async (c: BrowserCmd): Promise<BrowserResult> => {
    sent.push(c);
    if (c.op !== "snapshot") return { ok: true };
    const at = snapshots.length > 1 ? snapshots.shift() : snapshots[0];
    return at ? { ok: true, data: at } : { ok: false, error: "닫힘" };
  };
  return { sent, browser };
};
const safariByRead = (pages: ReturnType<typeof pageOf>[]) => {
  const sent: BrowserCmd[] = [];
  let read = 0;
  const browser = async (c: BrowserCmd): Promise<BrowserResult> => {
    sent.push(c);
    if (c.op !== "snapshot") return { ok: true };
    const at = pages[read] ?? pages[pages.length - 1];
    read++;
    return at ? { ok: true, data: at } : { ok: false, error: "닫힘" };
  };
  return { sent, browser, reads: () => read };
};
const PAGE = pageOf([
  { ref: "e9", kind: "input:text", label: "인증번호" },
  { ref: "e10", kind: "button", label: "확인" },
]);
const held = {
  tabId: 7,
  url: PAGE.url,
  label: "인증번호",
  kind: "input:text",
  code: { since: 1_000, from: "네이버", ref: "e9" },
};
const sms = (ranges: SmsRange[] = []) => ({
  since: 1_000,
  from: "네이버",
  latest: async (q: SmsRange) => {
    ranges.push(q);
    return { t: 2_000, from: "네이버", text: "인증번호 [482911]", code: "482911" };
  },
  ask: async () => undefined,
  stillEmpty: async () => true,
});

test("codeAgain: 진행 뒤 같은 페이지·같은 칸에만, 그 보낸 이(from)·since 의 문자 번호를 넣는다", async () => {
  const ranges: SmsRange[] = [];
  const s = safari([PAGE, PAGE]);
  const r = await codeAgain(s.browser, held, sms(ranges));
  expect(r.ok).toBe(true);
  expect(r.note).not.toContain("482911");
  expect(ranges[0]).toEqual({ since: 1_000, from: "네이버" });
  expect(s.sent.at(-1)).toEqual({ op: "type", args: { tabId: 7, ref: "e9", text: "482911" } });
});

test("codeAgain: 승인한 칸이 다시 읽은 페이지에서 다른 칸이 되었으면(칸만 바뀜) 넣지 않는다", async () => {
  const moved = safari([pageOf([{ ref: "e9", kind: "input:text", label: "검색어" }])]);
  const r = await codeAgain(moved.browser, held, sms());
  expect(r.note).toContain("다시 찾지 못했어요");
  expect(moved.sent.filter((c) => c.op === "type")).toHaveLength(0);
});

test("codeAgain: 페이지가 바뀌었거나 칸이 없으면 문자를 묻지도 넣지도 않는다", async () => {
  const ranges: SmsRange[] = [];
  const moved = safari([{ ...PAGE, url: "https://evil.example/verify" }]);
  expect((await codeAgain(moved.browser, held, sms(ranges))).note).toContain("페이지가 바뀌어서");
  const noField = safari([pageOf([{ ref: "e1", kind: "input:text", label: "검색어" }])]);
  expect((await codeAgain(noField.browser, held, sms(ranges))).note).toContain("다시 찾지 못했어요");
  expect(ranges).toHaveLength(0);
  for (const s of [moved, noField]) expect(s.sent.filter((c) => c.op === "type")).toHaveLength(0);
});

test("codeAgain: 승인한 칸이 이미 차 있으면 넣지 않는다", async () => {
  const filled = safari([pageOf([{ ref: "e9", kind: "input:text", label: "인증번호", filled: true }])]);
  expect((await codeAgain(filled.browser, held, sms())).note).toContain("칸에 이미 글이 있어요");
  expect(filled.sent.filter((c) => c.op === "type")).toHaveLength(0);
});

test("codeAgain: 승인 직후엔 빈 칸인데 기다리는 사이 지브가 넣었으면 넣지 않는다", async () => {
  const filled = pageOf([{ ref: "e9", kind: "input:text", label: "인증번호", filled: true }]);
  const later = safariByRead([PAGE, filled]);
  const r = await codeAgain(later.browser, held, sms());
  expect(later.reads()).toBe(2);
  expect(r.note).toContain("칸에 이미 글이 있어요");
  expect(later.sent.filter((c) => c.op === "type")).toHaveLength(0);
});

test("codeAgain: 이름이 같은 칸 둘이면 승인한 칸(ref)에만 넣고, 그 칸이 차 있으면 넣지 않는다", async () => {
  const two = pageOf([
    { ref: "e1", kind: "input:text", label: "인증번호", filled: true },
    { ref: "e2", kind: "input:text", label: "인증번호" },
  ]);
  const second = { ...held, code: { since: 1_000, from: "네이버", ref: "e2" } };
  const s = safari([two, two]);
  expect((await codeAgain(s.browser, second, sms())).ok).toBe(true);
  expect(s.sent.at(-1)).toEqual({ op: "type", args: { tabId: 7, ref: "e2", text: "482911" } });
  const listed = pageOf(two.items.map((i, n) => (n === 1 ? { ...i, filled: true } : i)));
  const first = safari([listed, listed]);
  expect((await codeAgain(first.browser, second, sms())).note).toContain("칸에 이미 글이 있어요");
  expect(first.sent.filter((c) => c.op === "type")).toHaveLength(0);
});

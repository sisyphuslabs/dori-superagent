import { expect, test } from "bun:test";

import { codeField, fillCode } from "../src/mac-login.ts";
import { doWeb, type WebPage } from "../src/mac-web.ts";

test("codeField: 차 있는 칸은 건너뛰고 빈 칸을 고르며, 모두 차 있으면 넣을 칸을 주지 않는다", () => {
  const items = [
    { ref: "e1", kind: "input:search", label: "인증번호 검색", filled: true },
    { ref: "e2", kind: "input:text", label: "인증번호 1자리", filled: true },
    { ref: "e4", kind: "input:tel", label: "인증번호 받을 전화번호" },
    { ref: "e3", kind: "input:text", label: "인증번호 6자리" },
  ];
  expect(codeField({ items })).toEqual({ ref: "e3" });
  expect(codeField({ items: [{ ...items[3]!, filled: true }, { ...items[1]! }] })).toEqual({ allFilled: true });
  expect(codeField({ items: [items[0]!] })).toEqual({});
});

const page = (items: WebPage["items"]): WebPage => ({
  url: "https://nid.naver.com/verify",
  title: "인증번호 입력",
  login: false,
  captcha: false,
  items,
  text: "",
});

const run = async (p: WebPage, act: Parameters<typeof doWeb>[0]) => {
  const held: unknown[] = [];
  const sent: unknown[] = [];
  const r = await doWeb(act, {
    browser: async (c: unknown) => (sent.push(c), { ok: true, data: p }),
    tab: 7,
    page: p,
    hold: async (t: unknown) => void held.push(t),
    stopped: () => false,
    codeSince: 1,
  });
  return { r, held, sent };
};

test("op code: 모든 인증번호 칸이 차 있으면 승인도 걸지 않고 '칸에 이미 글이 있어요'로 멈춘다", async () => {
  const got = await run(page([{ ref: "e1", kind: "input:text", label: "인증번호", filled: true }]), {
    do: "web",
    op: "code",
    from: "네이버",
  });
  expect(got.r.ok).toBe(false);
  expect(got.r.result).toContain("칸에 이미 글이 있어요");
  expect(got.held).toHaveLength(0);
  expect(got.sent).toHaveLength(0);
});

test("fillCode: 문자를 기다리는 사이 칸이 차면 넣지 않는다(지브가 먼저 넣었을 수 있음)", async () => {
  const sent: unknown[] = [];
  const deps = {
    browser: async (c: unknown) => (sent.push(c), { ok: true }),
    since: 1,
    from: "네이버",
    latest: async () => ({ t: 1, from: "네이버", text: "[Web발신] 인증번호 [482911]", code: "482911" }),
    ask: async () => undefined,
  };
  const alsoFilled = await fillCode(7, "e3", "인증번호", { ...deps, stillEmpty: async () => false }, { waitMs: 0 });
  expect(alsoFilled.ok).toBe(false);
  expect(alsoFilled.result).toContain("칸에 이미 글이 있어요");
  expect(sent).toHaveLength(0);
  const stillEmpty = await fillCode(7, "e3", "인증번호", { ...deps, stillEmpty: async () => true }, { waitMs: 0 });
  expect(stillEmpty.ok).toBe(true);
  expect(sent).toEqual([{ op: "type", args: { tabId: 7, ref: "e3", text: "482911" } }]);
});

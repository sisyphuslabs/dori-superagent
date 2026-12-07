import { expect, test } from "bun:test";

import type { BrowserCmd, BrowserResult } from "../src/browser-bridge.ts";
import { codeAgain } from "../src/mac-code.ts";
import type { SmsRange } from "../src/sms.ts";

const PAGE = {
  url: "https://nid.naver.com/verify",
  title: "인증번호 입력",
  login: false,
  captcha: false,
  items: [
    { ref: "e9", kind: "input:text", label: "인증번호" },
    { ref: "e10", kind: "button", label: "확인" },
  ],
  text: "",
};

const safari = (page: typeof PAGE | null) => {
  const sent: BrowserCmd[] = [];
  const browser = async (c: BrowserCmd): Promise<BrowserResult> => {
    sent.push(c);
    return c.op === "snapshot" ? (page ? { ok: true, data: page } : { ok: false, error: "닫힘" }) : { ok: true };
  };
  return { sent, browser };
};
const held = { tabId: 7, url: PAGE.url, label: "인증번호", kind: "input:text" };

test("codeAgain: 진행 뒤 같은 페이지·같은 칸에만, 그 보낸 이(from)·since 의 문자 번호를 넣는다", async () => {
  const s = safari(PAGE);
  const ranges: SmsRange[] = [];
  const r = await codeAgain(s.browser, held, {
    since: 1_000,
    from: "네이버",
    latest: async (q) => {
      ranges.push(q);
      return { t: 2_000, from: "네이버", text: "인증번호 [482911]", code: "482911" };
    },
    ask: async () => undefined,
  });
  expect(r.ok).toBe(true);
  expect(r.note).not.toContain("482911");
  expect(ranges[0]).toEqual({ since: 1_000, from: "네이버" });
  expect(s.sent.at(-1)).toEqual({ op: "type", args: { tabId: 7, ref: "e9", text: "482911" } });
});

test("codeAgain: 페이지가 바뀌었거나 칸이 없으면 문자를 묻지도 넣지도 않는다", async () => {
  let asked = 0;
  const d = {
    since: 1,
    from: "네이버",
    latest: async () => {
      asked++;
      return null;
    },
    ask: async () => undefined,
  };
  const moved = safari({ ...PAGE, url: "https://evil.example/verify" });
  expect((await codeAgain(moved.browser, held, d)).note).toContain("페이지가 바뀌어서");
  const noField = safari({ ...PAGE, items: [{ ref: "e1", kind: "input:text", label: "검색어" }] });
  expect((await codeAgain(noField.browser, held, d)).note).toContain("칸이 페이지에 없어서");
  expect(asked).toBe(0);
  for (const s of [moved, noField]) expect(s.sent.filter((c) => c.op === "type")).toHaveLength(0);
});

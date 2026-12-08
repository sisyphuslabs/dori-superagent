import { expect, test } from "bun:test";

import type { BrowserCmd, BrowserResult } from "../src/browser-bridge.ts";
import { codeField, fillCode, noSmsText } from "../src/mac-login.ts";
import { approvalText, type MacTask } from "../src/mac.ts";
import { doWeb, parseWebAct, type WebPage, webCtx, webView } from "../src/mac-web.ts";
import { parseSince, type SmsHit, smsFetch, smsFetchOf, waitSms } from "../src/sms.ts";

const hit = (o: Partial<SmsHit> = {}): SmsHit => ({
  t: Date.parse("2026-12-06T10:00:00Z"),
  from: "1588-1234",
  text: "[Web발신] 인증번호 [482911] 입니다",
  code: "482911",
  ...o,
});

test("--since: 밀리초, ISO 시각, 분 수, -5m 를 받고 엉뚱한 글자는 거절한다", () => {
  const now = Date.parse("2026-12-06T10:00:00Z");
  expect(parseSince("1796595600000", now)).toBe(1796595600000);
  expect(parseSince("2026-12-06T09:30:00Z", now)).toBe(Date.parse("2026-12-06T09:30:00Z"));
  expect(parseSince("-5m", now)).toBe(now - 5 * 60_000);
  expect(parseSince("-1h", now)).toBe(now - 3_600_000);
  expect(parseSince("3", now)).toBe(now - 3 * 60_000);
  expect(parseSince(undefined, now)).toBe(now - 10 * 60_000);
  expect(parseSince("1796595600", now)).toBe(1796595600000);
  expect(() => parseSince("어제 쯤", now)).toThrow();
});

test("waitSms: 문자는 물을 때마다 다시 묻고, 없으면 waitMs 만큼만 기다린다", async () => {
  const waits: number[] = [];
  let n = 0;
  const found = await waitSms(
    async () => (++n === 3 ? hit() : null),
    { since: 1 },
    { waitMs: 10_000, tickMs: 3_000, sleep: async (ms) => void waits.push(ms) },
  );
  expect(found?.code).toBe("482911");
  expect(waits).toEqual([3_000, 3_000]);
  const none = await waitSms(async () => null, { since: 1 }, { waitMs: 0, sleep: async () => undefined });
  expect(none).toBeNull();
  const bounded = await waitSms(
    async () => null,
    { since: 1 },
    { waitMs: 4_000, tickMs: 3_000, sleep: async (ms) => void waits.push(ms) },
  );
  expect(bounded).toBeNull();
  expect(waits.at(-2)).toBe(3_000);
  expect(waits.at(-1)).toBe(1_000);
});

test("smsFetch: 허브 열쇠를 머리말로 보내고 since·from 을 그대로 넘긴다; 열쇠가 없으면 묻지 않는다", async () => {
  const asked: string[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (u: string, init: RequestInit) => {
    asked.push(`${u} ${JSON.stringify(init.headers)}`);
    return new Response(JSON.stringify({ sms: hit({ code: null }) }), { status: 200 });
  }) as typeof fetch;
  try {
    const got = await smsFetch(async () => ({ key: "hub-secret", api: "https://door.example/api" }))({
      since: 1_795_964_800_000,
      from: "테스트",
    });
    expect(got?.code).toBeNull();
    expect(asked[0]).toContain("/api/hub/sms?since=1795964800000&from=");
    expect(asked[0]).toContain('"x-hub":"hub-secret"');
    const lookups: string[][] = [];
    const saved = process.env["DORITALK_HUB_KEY"];
    delete process.env["DORITALK_HUB_KEY"];
    try {
      const none = smsFetchOf(async (argv) => void lookups.push(argv));
      await expect(none({ since: 1 })).rejects.toThrow("허브 열쇠가 없어요");
      const once = smsFetchOf(async (argv) => (lookups.push(argv), "k"));
      await once({ since: 1 });
      await once({ since: 2 });
      expect(lookups).toHaveLength(2);
    } finally {
      if (saved !== undefined) process.env["DORITALK_HUB_KEY"] = saved;
    }
  } finally {
    globalThis.fetch = real;
  }
});

test("인증번호 칸: 이름이 인증·verification 류이고 글자 칸인 것만 고른다(암호·검색은 아니다)", () => {
  const items = [
    { ref: "e1", kind: "input:search", label: "인증번호 검색" },
    { ref: "e2", kind: "input:text", label: "비밀번호" },
    { ref: "e4", kind: "input:tel", label: "인증번호 받을 전화번호" },
    { ref: "e5", kind: "input:text", label: "인증 메일 주소" },
    { ref: "e3", kind: "input:text", label: "인증번호 6자리" },
  ];
  expect(codeField({ items })).toEqual({ ref: "e3" });
  expect(codeField({ items: [items[0]!, items[1]!] })).toEqual({});
});

const codePage: WebPage = {
  url: "https://nid.naver.com/verify",
  title: "인증번호 입력",
  login: false,
  captcha: false,
  items: [
    { ref: "e1", kind: "input:text", label: "인증번호" },
    { ref: "e2", kind: "button", label: "확인" },
  ],
  text: "문자로 받은 인증번호 6자리를 넣어 주세요",
};

const web = (answer: (c: BrowserCmd) => BrowserResult = () => ({ ok: true })) => {
  const sent: BrowserCmd[] = [];
  const browser = async (c: BrowserCmd) => {
    sent.push(c);
    return answer(c);
  };
  return { sent, browser };
};

test("code op: 보낸 이(from)를 받아 도리방 승인을 걸고, 그 자리에선 아무것도 넣지 않는다", async () => {
  expect(parseWebAct({ op: "code", from: " 네이버 " })).toEqual({ do: "web", op: "code", from: "네이버" });
  expect(parseWebAct({ op: "code" })).toEqual({ do: "web", op: "code" });
  expect(parseWebAct({ op: "code", from: "x".repeat(41) })).toEqual({ do: "web", op: "code" });
  const w = web();
  const held: MacTask[] = [];
  const ctx = webCtx(
    { browser: w.browser, codeSince: 1_000, hold: async (t) => void held.push(t), stopped: () => false },
    7,
    codePage,
  );
  expect(ctx.codeSince).toBe(1_000);
  const r = await doWeb({ do: "web", op: "code", from: "네이버" }, ctx);
  expect(r.ok).toBe(false);
  expect(r.end?.held).toBe(true);
  expect(held).toEqual([
    {
      app: "Safari",
      steps: ["인증번호 넣기: 인증번호"],
      web: {
        tabId: 7,
        url: codePage.url,
        label: "인증번호",
        kind: "input:text",
        code: { since: 1_000, from: "네이버", ref: "e1" },
      },
    },
  ]);
  expect(approvalText("x", held[0]!, held[0]!.steps)).toContain('"네이버" 문자 속 인증번호 → "인증번호" 칸');
  expect(w.sent).toHaveLength(0);
  expect(webView(codePage, true)).toContain("a code field is here");
  expect(webView(codePage)).not.toContain("a code field is here");
});

test("code op: 칸이 없거나, 문자 도구가 없거나, from 이 없으면 승인도 걸지 않는다", async () => {
  const w = web();
  const held: MacTask[] = [];
  const base = { browser: w.browser, tab: 7, hold: async (t: MacTask) => void held.push(t), stopped: () => false };
  const noField = await doWeb(
    { do: "web", op: "code", from: "네이버" },
    { ...base, codeSince: 1, page: { ...codePage, items: [] } },
  );
  expect(noField.result).toContain("인증번호 칸이 없어요");
  const noTool = await doWeb({ do: "web", op: "code", from: "네이버" }, { ...base, page: codePage });
  expect(noTool.result).toContain("문자 도구");
  const noFrom = await doWeb({ do: "web", op: "code" }, { ...base, codeSince: 1, page: codePage });
  expect(noFrom.result).toContain('"from"');
  expect(held).toHaveLength(0);
  expect(w.sent).toHaveLength(0);
});

test("fillCode: 이 일을 시작한 때(since)로 문자를 묻고, 번호를 칸에 넣는다", async () => {
  const w = web();
  const asked: string[] = [];
  const ranges: { since: number; from?: string }[] = [];
  const ok = await fillCode(7, "e1", "인증번호", {
    browser: w.browser,
    since: 1_000,
    latest: async (r) => {
      ranges.push(r);
      return r.since === 1_000 ? hit() : null;
    },
    ask: async (t) => void asked.push(t),
    stillEmpty: async () => true,
  });
  expect(ok.ok).toBe(true);
  expect(ok.result).toContain("인증번호");
  expect(ok.result).not.toContain("482911");
  expect(w.sent).toEqual([{ op: "type", args: { tabId: 7, ref: "e1", text: "482911" } }]);
  expect(asked).toHaveLength(0);
  expect(ranges[0]?.since).toBe(1_000);
});

test("fillCode: 기다려도 문자가 없으면 도리방에 '문자 안 옴'을 묻고 아무것도 넣지 않는다", async () => {
  const w = web();
  const asked: string[] = [];
  const r = await fillCode(
    7,
    "e1",
    "인증번호",
    {
      browser: w.browser,
      since: 1,
      from: "네이버",
      latest: async () => null,
      ask: async (t) => void asked.push(t),
      stillEmpty: async () => true,
    },
    { waitMs: 0 },
  );
  expect(r.ok).toBe(false);
  expect(r.result).toContain("지브가 넣어야");
  expect(asked).toEqual([noSmsText("인증번호", 0)]);
  expect(w.sent).toHaveLength(0);
});

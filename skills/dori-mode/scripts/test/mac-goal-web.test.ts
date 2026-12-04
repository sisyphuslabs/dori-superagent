import { expect, test } from "bun:test";

import type { Engine, Reply } from "../src/mac-engine.ts";
import { type GoalDeps, runGoal } from "../src/mac-goal.ts";

// No app is touched in these: the engine shows one calculator window and answers nothing else.
const engine = (): Engine => {
  const call = async (method: string): Promise<Reply> =>
    method === "windows"
      ? { result: [{ id: "9", app: "계산기", title: "계산기", focused: false }] }
      : method === "ax.snapshot"
        ? { result: { text: '- button "6" [ref=e2]' } }
        : { result: [] };
  return { call, close: async () => undefined };
};
const PLAN = '{"feasible":true,"milestones":["첫 기사가 열려 있다"]}';
const deps = (answers: string[]): GoalDeps => ({
  stopped: () => false,
  sleep: async () => undefined,
  waitMs: 1,
  maxWaits: 1,
  photos: false,
  openApp: async () => undefined,
  hold: async () => undefined,
  think: async () => {
    const a = answers.shift();
    return a ? { text: a } : { error: "no answer" };
  },
});

const webPage = (captcha = false) => ({
  url: "https://news.example/",
  title: "뉴스",
  login: false,
  captcha,
  items: [{ ref: "e4", kind: "a", label: "첫 기사", href: "https://news.example/1" }],
  text: "오늘의 뉴스",
});

test("a website goal runs in its own Safari tab: the next question shows that page, and clicks go to that tab", async () => {
  const sent: string[] = [];
  const prompts: string[] = [];
  const d = deps([
    PLAN,
    '{"do":"web","op":"open","url":"https://news.example"}',
    '{"do":"web","op":"click","ref":"e4"}',
    '{"do":"done","answer":"첫 기사를 열었어요"}',
  ]);
  const r = await runGoal(engine(), "뉴스 첫 기사 열어", {
    ...d,
    think: async (tier, p) => {
      prompts.push(p);
      return d.think(tier, p);
    },
    browser: async (c) => {
      sent.push(`${c.op}:${JSON.stringify(c.args)}`);
      return c.op === "open"
        ? { ok: true, data: { tabId: 5 } }
        : c.op === "snapshot"
          ? { ok: true, data: webPage() }
          : { ok: true };
    },
  });
  expect(r.ok).toBe(true);
  expect(sent[0]).toBe('open:{"url":"https://news.example","active":false}');
  expect(sent).toContain('click:{"tabId":5,"ref":"e4"}');
  expect(prompts[2]).toContain('- a "첫 기사" [e4]');
  expect(prompts[2]).not.toContain('button "6"');
  expect(r.recipe).toBeUndefined();
});

test("a captcha on the task's page waits for the owner; unsolved, the task stops untouched", async () => {
  const d = deps([PLAN, '{"do":"web","op":"open","url":"https://news.example"}']);
  const asked: string[] = [];
  const clicks: string[] = [];
  const r = await runGoal(engine(), "뉴스 열어", {
    ...d,
    browser: async (c) => {
      if (c.op === "click") clicks.push("click");
      return c.op === "open" ? { ok: true, data: { tabId: 5 } } : { ok: true, data: webPage(true) };
    },
    waitCaptcha: async (url) => {
      asked.push(url);
      return false;
    },
  });
  expect(r.ok).toBe(false);
  expect(r.text).toContain("캡챠");
  expect(asked).toEqual(["https://news.example/"]);
  expect(clicks).toHaveLength(0);
});

test("a 'done' about a website whose page was never read is refused, not reported as an answer", async () => {
  const d = deps([
    PLAN,
    '{"do":"web","op":"open","url":"https://news.example"}',
    '{"do":"done","answer":"맨 위 글은 예전에 본 제목이에요"}',
    '{"do":"done","answer":"맨 위 글은 예전에 본 제목이에요"}',
  ]);
  const r = await runGoal(engine(), "뉴스 맨 위 글", {
    ...d,
    browser: async () => ({ ok: false, error: "the hand did not answer in time" }),
  });
  expect(r.ok).toBe(false);
  expect(r.text).not.toContain("예전에 본 제목");
  expect(r.history.some((h) => h.act === "(끝이라고 함)")).toBe(true);
});

test("a head giving up over a captcha the page check missed still asks the owner in 도리방, and goes on once solved", async () => {
  const d = deps([
    PLAN,
    '{"do":"web","op":"open","url":"https://news.example"}',
    '{"do":"fail","reason":"보안을 위해 추가 확인 캡차가 떠서 못 해요"}',
    '{"do":"done","answer":"첫 기사를 열었어요"}',
  ]);
  const asked: string[] = [];
  let solved = false;
  const r = await runGoal(engine(), "뉴스 열어", {
    ...d,
    browser: async (c) =>
      c.op === "open"
        ? { ok: true, data: { tabId: 5 } }
        : { ok: true, data: { ...webPage(), text: solved ? "풀린 뒤" : "보안을 위해 추가 확인" } },
    waitCaptcha: async (url, same) => {
      asked.push(url);
      solved = true;
      return !(await same());
    },
  });
  expect(asked).toEqual(["https://news.example/"]);
  expect(r.ok).toBe(true);
  expect(r.history.some((h) => h.act === "캡챠")).toBe(true);
});

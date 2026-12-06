/** The live scenarios against fakes: a real answer passes, a missing one fails at its budget, a missing permission skips. */
import { expect, test } from "bun:test";

import { runEval, saysNumber } from "../src/live-eval.ts";
import { browserRead, doritalkRoom, macHead } from "../src/live-eval-scenarios.ts";
import { fakeDeps, reply, SETTINGS } from "./live-eval-fakes.ts";

test("only the number itself counts: 142, 420 or a status line holding 42 is not an answer of 42", () => {
  expect(saysNumber("답은 42", "42")).toBe(true);
  expect(saysNumber("42", "42")).toBe(true);
  expect(saysNumber("142", "42")).toBe(false);
  expect(saysNumber("420개", "42")).toBe(false);
  expect(saysNumber("#42 리뷰 끝, 다음은 7번", "42")).toBe(false);
  expect(saysNumber("레인 6/7", "67")).toBe(false);
  expect(saysNumber("67번 완료", "67")).toBe(false);
  expect(saysNumber("답: 67", "67")).toBe(true);
  expect(saysNumber("67.", "67")).toBe(true);
});

test("도리 손: its own tab is reused when it is there, a new one opens behind the owner's when it is not", async () => {
  const ops: [string, Record<string, unknown>][] = [];
  const browser = (tabs: unknown[]) => async (op: string, args: Record<string, unknown>) => {
    ops.push([op, args]);
    if (op === "tabs") return { ok: true, data: tabs };
    if (op === "open") return { ok: true, data: { tabId: 5 } };
    if (op === "text") return { ok: true, data: { text: "GeekNews - 개발 뉴스" } };
    return { ok: true };
  };
  const reuse = fakeDeps(() => ({}), { browser: browser([{ tabId: 3, url: "https://news.hada.io/topic" }]) });
  expect((await browserRead(reuse.deps, SETTINGS)).status).toBe("pass");
  expect(ops.map((o) => o[0])).toEqual(["tabs", "go", "text"]);
  ops.length = 0;
  const fresh = fakeDeps(() => ({}), { browser: browser([]) });
  expect((await browserRead(fresh.deps, SETTINGS)).status).toBe("pass");
  expect(ops[1]).toEqual(["open", { url: SETTINGS.site, active: false }]);
  expect(ops[2]).toEqual(["text", { tabId: 5 }]);
});

test("도리 손: a bridge with no Safari hand attached is skipped, not a regression", async () => {
  const { deps } = fakeDeps(() => ({}), { browser: async () => ({ ok: false, error: "bridge down" }) });
  const r = await browserRead(deps, SETTINGS);
  expect(r.status).toBe("skip");
  expect(r.detail).toContain("bridge down");
});

test("도리 손: Safari not letting the hand into the site is a skip", async () => {
  const browser = async (op: string) =>
    op === "tabs"
      ? { ok: true, data: [] }
      : op === "open"
        ? { ok: true, data: { tabId: 1 } }
        : { ok: false, error: "도리 손이 이 사이트에 들어갈 권한이 없어요" };
  expect((await browserRead(fakeDeps(() => ({}), { browser }).deps, SETTINGS)).status).toBe("skip");
});

test("도리 손: an open page without the mark fails", async () => {
  const browser = async (op: string) =>
    op === "tabs"
      ? { ok: true, data: [] }
      : op === "open"
        ? { ok: true, data: { tabId: 1 } }
        : { ok: true, data: { text: "502" } };
  expect((await browserRead(fakeDeps(() => ({}), { browser }).deps, SETTINGS)).status).toBe("fail");
});

test("맥손 머리: the answer must name the site; no answer or a wrong one fails", async () => {
  const ask = (answer: string | undefined) => fakeDeps(() => ({}), { macJob: async () => answer }).deps;
  expect(
    (
      await macHead(
        ask("맥 작업 끝: 목표\nGeekNews\n한 일:\n1. 사파리 탭: open https://news.hada.io/ → ok\n모델: x"),
        SETTINGS,
      )
    ).status,
  ).toBe("pass");
  expect((await macHead(ask("맥 작업 끝: 목표\n모르겠어요\n한 일:\n1. text → GeekNews"), SETTINGS)).status).toBe(
    "fail",
  );
  // A failed job that names the site in its excuse is not a pass.
  expect((await macHead(ask("맥 작업 실패: 목표\nGeekNews 페이지를 못 열었어요"), SETTINGS)).status).toBe("fail");
  expect((await macHead(ask("맥손이 다른 일을 쓰는 중이라 시험 일을 시작하지 못했어요"), SETTINGS)).status).toBe(
    "skip",
  );
  expect((await macHead(ask(undefined), SETTINGS)).detail).toContain("답하지 않았어요");
  // A stopped 맥손 or no 맥손 tab: the job is never queued, so there is no six-minute wait ending in a fail.
  let queued = false;
  const off = fakeDeps(() => ({}), {
    macBlocked: async () => "멈춤 스위치가 켜져 있어요",
    macJob: async () => {
      queued = true;
      return "GeekNews";
    },
  }).deps;
  expect((await macHead(off, SETTINGS)).status).toBe("skip");
  expect(queued).toBe(false);
  // A locked screen or the owner at the keyboard: 맥손 could not run, so the deploy is not rolled back for it.
  expect((await macHead(ask("맥 화면이 잠겨 있거나 꺼져 있어요"), SETTINGS)).status).toBe("skip");
});

test("a scenario that throws is one fail line, and the others still report", async () => {
  const { deps } = fakeDeps(() => ({}));
  const results = await runEval(deps, SETTINGS, {
    broken: async () => {
      throw new Error("boom");
    },
    fine: async () => ({ status: "pass", detail: "ok" }),
  });
  expect(results.map((r) => [r.name, r.status])).toEqual([
    ["broken", "fail"],
    ["fine", "pass"],
  ]);
  expect(results[0]?.detail).toContain("boom");
});

test("a refused key stops the wait at once with the cause, instead of waiting out the budget", async () => {
  const f = fakeDeps((url) => (url.includes("/send?") ? { id: 7 } : reply({ error: "열쇠가 없거나 틀렸어요" }, 401)));
  const results = await runEval(f.deps, SETTINGS, { 도리톡: doritalkRoom });
  expect(results[0]?.status).toBe("skip");
  expect(results[0]?.detail).toContain("401");
  expect(results[0]?.ms).toBeLessThan(SETTINGS.pollMs);
});

test("scenarios that share the Safari hand run one after the other; the rest run beside them", async () => {
  const log: string[] = [];
  const { deps } = fakeDeps(() => ({}));
  const step = (name: string) => async () => {
    log.push(`${name}+`);
    await Promise.resolve();
    log.push(`${name}-`);
    return { status: "pass" as const, detail: "" };
  };
  const results = await runEval(deps, SETTINGS, { a: step("a"), b: step("b"), c: step("c") }, new Set(["a", "b"]));
  expect(results.map((r) => r.name)).toEqual(["a", "b", "c"]);
  expect(log.indexOf("a-")).toBeLessThan(log.indexOf("b+"));
});

test("도리 손: a hand that will not take the command, or never returns the page, is a skip", async () => {
  const noOpen = async (op: string) => (op === "tabs" ? { ok: true, data: [] } : { ok: false, error: "timed out" });
  expect((await browserRead(fakeDeps(() => ({}), { browser: noOpen }).deps, SETTINGS)).status).toBe("skip");
  const noText = async (op: string) =>
    op === "tabs"
      ? { ok: true, data: [] }
      : op === "open"
        ? { ok: true, data: { tabId: 1 } }
        : { ok: false, error: "x" };
  expect((await browserRead(fakeDeps(() => ({}), { browser: noText }).deps, SETTINGS)).status).toBe("skip");
});

test("도리 손: a bridge that is not listening (the call throws) is a skip, not a fail", async () => {
  const browser = async () => {
    throw new Error("connect ECONNREFUSED 127.0.0.1:47613");
  };
  const r = await browserRead(fakeDeps(() => ({}), { browser }).deps, SETTINGS);
  expect(r.status).toBe("skip");
  expect(r.detail).toContain("ECONNREFUSED");
});

test("맥손 머리: no answer, but 맥손 got stopped or busy meanwhile, is a skip", async () => {
  let calls = 0;
  const deps = fakeDeps(() => ({}), {
    macBlocked: async () => (++calls > 1 ? "멈춤 스위치가 켜져 있어요" : undefined),
    macJob: async () => undefined,
  }).deps;
  expect((await macHead(deps, SETTINGS)).status).toBe("skip");
});

test("the deploy gate leaves out 디코도리 until its bot path posts the finished answer", async () => {
  const { DEPLOY_SCENARIOS, SCENARIOS } = await import("../src/live-eval-scenarios.ts");
  expect(Object.keys(SCENARIOS)).toContain("디코도리");
  expect(Object.keys(DEPLOY_SCENARIOS)).toEqual(["도리톡", "도리 손", "맥손 머리"]);
});

test("맥손 머리: an answer guessed without opening the site fails; the Korean name counts as the answer", async () => {
  const ask = (answer: string) => fakeDeps(() => ({}), { macJob: async () => answer }).deps;
  expect((await macHead(ask("맥 작업 끝: 목표\nGeekNews\n모델: x"), SETTINGS)).detail).toContain("열지 않고");
  expect(
    (
      await macHead(
        ask("맥 작업 끝: 목표\n긱뉴스\n한 일:\n1. 사파리 탭: open https://news.hada.io/ → ok\n모델: x"),
        SETTINGS,
      )
    ).status,
  ).toBe("pass");
});

test("the nightly fixer leaves out the live check's own 맥손 jobs", async () => {
  const { fixableFailure } = await import("../src/mac-learn.ts");
  const e = { at: "", id: "x", ok: false, held: false, text: "엔진을 못 찾았어요", turns: [] };
  expect(fixableFailure({ ...e, goal: "[회귀 시험] 사파리 뒤쪽 탭에서 …" })).toBe(false);
  expect(fixableFailure({ ...e, goal: "메모 앱에 장보기 적어" })).toBe(true);
});

test("two checks started in the same second ask different sums", async () => {
  const { question } = await import("../src/live-eval.ts");
  expect(question({ random: () => 0.1 }).text).not.toBe(question({ random: () => 0.7 }).text);
});

test("맥손 머리: any Safari step naming the site counts as having opened it (text, go or open)", async () => {
  const ask = (answer: string) => fakeDeps(() => ({}), { macJob: async () => answer }).deps;
  const report = "맥 작업 끝: 목표\nGeekNews\n한 일:\n1. 사파리 탭: text https://news.hada.io/ → ok\n모델: x";
  expect((await macHead(ask(report), SETTINGS)).status).toBe("pass");
});

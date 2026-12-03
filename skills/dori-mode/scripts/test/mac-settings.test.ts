import { expect, test } from "bun:test";

import { parseAct } from "../src/mac-brain.ts";
import type { Engine, Reply } from "../src/mac-engine.ts";
import { type GoalDeps, runGoal } from "../src/mac-goal.ts";
import type { MacTask } from "../src/mac.ts";

type LockOpts = {
  /** A password window is up from the first reading on (left there by an earlier request). */
  stale?: boolean;
  /** A password window appears after a press and stays for this many window readings. */
  afterPress?: number;
  /** The app's own window holds a password sheet from the first reading (Safari '서명 안 된 확장 허용'). */
  sheet?: boolean;
  /** The app's own window holds a password sheet once a press has happened. */
  sheetAfterPress?: boolean;
};
const SHEET = [
  "  - sheet [ref=e39]",
  '      - statictext [ref=e43]: "허용하려면 ‘집’ 사용자의 암호를 입력하십시오."',
  '      - textfield "암호" [ref=e44] (focused)',
  '      - button "확인" [ref=e45]',
].join("\n");
/** System Settings on the Full Disk Access page, with the password sheet each option describes. */
const settings = (pressed: string[], o: LockOpts = {}) => {
  let left = 0;
  let acted = false;
  const call = async (method: string, params: Record<string, unknown> = {}): Promise<Reply> => {
    if (method === "ax.perform") {
      pressed.push(String(params["ref"]));
      acted = true;
      left = o.afterPress ?? 0;
    }
    if (method === "windows") {
      const lock = o.stale || left > 0 ? [{ id: "9", app: "SecurityAgent", title: "", focused: true }] : [];
      if (!o.stale && left > 0) left--;
      return { result: [...lock, { id: "1", app: "시스템 설정", title: "전체 디스크 접근 권한", focused: false }] };
    }
    if (method === "ax.snapshot") {
      const sheet = o.sheet || (o.sheetAfterPress && acted) ? `\n${SHEET}` : "";
      return { result: { text: `- button "추가" [ref=e3]${sheet}` } };
    }
    if (method === "menus.items") return { result: [] };
    return { result: {} };
  };
  return { call, close: async () => undefined } as Engine;
};
const PLAN = '{"feasible":true,"milestones":["전체 디스크 접근 권한에 추가 창이 떠 있다"]}';
const deps = (answers: string[], held: MacTask[], extra: Partial<GoalDeps> = {}): GoalDeps => ({
  stopped: () => false,
  sleep: async () => undefined,
  waitMs: 1,
  maxWaits: 1,
  photos: false,
  openApp: async () => undefined,
  hold: async (t) => void held.push(t),
  think: async () => {
    const a = answers.shift();
    return a ? { text: a } : { error: "no answer" };
  },
  ...extra,
});
const press = ['{"do":"look","app":"시스템 설정"}', '{"do":"press","app":"시스템 설정","step":"추가"}'];

test("System Settings pages open by their own address; other schemes are still dropped", () => {
  const url = "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles";
  expect(parseAct(`{"do":"open","app":"System Settings","url":"${url}"}`)).toEqual({
    do: "open",
    app: "System Settings",
    url,
  });
  expect(parseAct('{"do":"open","app":"System Settings","url":"x-apple.systempreferences:a b; rm"}')).toEqual({
    do: "open",
    app: "System Settings",
  });
});

test("a press in System Settings waits for 진행, unless the owner let 맥손 press there (settingsFree)", async () => {
  const held: MacTask[] = [];
  const pressed: string[] = [];
  const r = await runGoal(settings(pressed), "g", deps([PLAN, ...press], held));
  expect(r.held).toBe(true);
  expect(pressed).toEqual([]);

  const free: MacTask[] = [];
  await runGoal(
    settings(pressed),
    "g",
    deps([PLAN, ...press, '{"do":"done","answer":"추가 창을 열었어요"}'], free, { settingsFree: true }),
  );
  expect(free).toEqual([]);
  expect(pressed).toEqual(["e3"]);
});

test("a password sheet the task's own press raised is the owner's: the task waits for it to close, then goes on", async () => {
  const pressed: string[] = [];
  const waited: string[] = [];
  const answers = [PLAN, ...press, '{"do":"done","answer":"됐어요"}'];
  const r = await runGoal(
    settings(pressed, { afterPress: 2 }),
    "g",
    deps(answers, [], { settingsFree: true, waitPassword: async (app) => (waited.push(app), true) }),
  );
  expect(waited).toEqual(["SecurityAgent"]);
  expect(r.ok).toBe(true);
  expect(r.history.find((h) => h.act === "맥 암호 창")).toEqual({ act: "맥 암호 창", result: "지브가 넣었어요" });

  const gave = await runGoal(
    settings([], { afterPress: 99 }),
    "g",
    deps([PLAN, ...press], [], { settingsFree: true, waitPassword: async () => false }),
  );
  expect(gave.ok).toBe(false);
  expect(gave.text).toContain("암호 창");
});

// 2026-12-03 밤: a read-only check was lost because a password window left up by the request before it (no press in
// this run could have raised one) was waited on until the owner, asleep, never answered.
test("a password window left up by an earlier request does not stop a task that has not acted", async () => {
  const waited: string[] = [];
  const r = await runGoal(
    settings([], { stale: true }),
    "g",
    deps([PLAN, '{"do":"look","app":"시스템 설정"}', '{"do":"done","answer":"켜져 있어요"}'], [], {
      settingsFree: true,
      waitPassword: async (app) => (waited.push(app), false),
    }),
  );
  expect(r.ok).toBe(true);
  expect(r.text).toBe("켜져 있어요");
  expect(waited).toEqual([]);
  expect(r.history.some((h) => h.result.includes("이전 요청"))).toBe(true);
});

test("a password sheet inside the app's own window waits once this run's press raised it", async () => {
  const waited: string[] = [];
  const r = await runGoal(
    settings([], { sheetAfterPress: true }),
    "g",
    deps([PLAN, ...press, '{"do":"done","answer":"됐어요"}'], [], {
      settingsFree: true,
      waitPassword: async (app, inWindow) => (waited.push(`${app}:${inWindow}`), true),
    }),
  );
  expect(waited).toEqual(["시스템 설정:1"]);
  expect(r.ok).toBe(true);
});

test("a password sheet left in the app's window by an earlier request does not stop a task that has not acted", async () => {
  const waited: string[] = [];
  const r = await runGoal(
    settings([], { sheet: true }),
    "g",
    deps([PLAN, '{"do":"done","answer":"켜져 있어요"}'], [], {
      settingsFree: true,
      waitPassword: async (app, inWindow) => (waited.push(`${app}:${inWindow}`), false),
    }),
  );
  expect(r.ok).toBe(true);
  expect(waited).toEqual([]);
});

import { expect, test } from "bun:test";

import { parseAct } from "../src/mac-brain.ts";
import type { Engine, Reply } from "../src/mac-engine.ts";
import { type GoalDeps, runGoal } from "../src/mac-goal.ts";
import type { MacTask } from "../src/mac.ts";

/** System Settings on the Full Disk Access page; a password sheet shows for `lockTurns` window readings. */
const settings = (pressed: string[], lockTurns = 0) => {
  let reads = 0;
  const call = async (method: string, params: Record<string, unknown> = {}): Promise<Reply> => {
    if (method === "ax.perform") pressed.push(String(params["ref"]));
    if (method === "windows") {
      reads++;
      const lock = reads <= lockTurns ? [{ id: "9", app: "SecurityAgent", title: "", focused: true }] : [];
      return { result: [...lock, { id: "1", app: "시스템 설정", title: "전체 디스크 접근 권한", focused: false }] };
    }
    if (method === "ax.snapshot") return { result: { text: '- button "추가" [ref=e3]' } };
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

test("a password sheet is the owner's: the task waits for it to close, then goes on; never typed into", async () => {
  const pressed: string[] = [];
  const waited: string[] = [];
  const answers = [PLAN, ...press, '{"do":"done","answer":"됐어요"}'];
  const r = await runGoal(
    settings(pressed, 2),
    "g",
    deps(answers, [], { settingsFree: true, waitPassword: async (app) => (waited.push(app), true) }),
  );
  expect(waited).toEqual(["SecurityAgent"]);
  expect(r.ok).toBe(true);
  expect(r.history[0]).toEqual({ act: "맥 암호 창", result: "지브가 넣었어요" });

  const gave = await runGoal(settings([], 99), "g", deps([PLAN], [], { waitPassword: async () => false }));
  expect(gave.ok).toBe(false);
  expect(gave.text).toContain("암호 창");
});

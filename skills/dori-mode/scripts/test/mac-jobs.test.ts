import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type DoriConfig, defaultConfig } from "../src/config.ts";
import { decidePending, dequeue, enqueue, inHerdr, type Job, macDir, submit } from "../src/mac-jobs.ts";

const steps = (j: Job | undefined) => (j && "task" in j ? j.task.steps : j);

const dirs: string[] = [];
const cfg = (): DoriConfig => {
  const d = mkdtempSync(join(tmpdir(), "mac-jobs-"));
  dirs.push(d);
  return { ...defaultConfig(d), stateDir: d };
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

test("a task with a send/delete/pay step is held for 도리방, and runs nowhere until 진행", async () => {
  const c = cfg();
  const r = await submit(c, { app: "메일", steps: ["받는 사람", "보내기"] }, true, false, {});
  expect(r).toBe("held");
  const [pending] = readdirSync(macDir(c, "pending"));
  expect(pending).toBeDefined();
  expect(dequeue(c)).toBeUndefined();
  const id = (pending ?? "").replace(/\.json$/, "");
  expect(decidePending(c, id, true)).toBe(true);
  expect(decidePending(c, id, true)).toBe(false);
  expect(steps(dequeue(c))).toEqual(["받는 사람", "보내기"]);
  expect(dequeue(c)).toBeUndefined();
});

test("버리기 drops a held task; outside Herdr a safe task queues for 맥손, oldest first", async () => {
  const c = cfg();
  await submit(c, { app: "메일", steps: ["삭제"] }, false, false, {});
  const id = (readdirSync(macDir(c, "pending"))[0] ?? "").replace(/\.json$/, "");
  expect(decidePending(c, id, false)).toBe(true);
  expect(existsSync(macDir(c, "pending", `${id}.json`))).toBe(false);
  expect(dequeue(c)).toBeUndefined();
  expect(await submit(c, { app: "계산기", steps: ["1"] }, false, false, {})).toBe("queued");
  expect(await submit(c, { app: "계산기", steps: ["2"] }, false, false, {})).toBe("queued");
  expect(steps(dequeue(c))).toEqual(["1"]);
  expect(steps(dequeue(c))).toEqual(["2"]);
});

test("Herdr is told apart by its terminal id", () => {
  expect(inHerdr({ HC_TERMINAL_ID: "t5w" })).toBe(true);
  expect(inHerdr({})).toBe(false);
});

test("a spoken request queues as a goal for 맥손", () => {
  const c = cfg();
  enqueue(c, { id: "m1", goal: "계산기로 6 곱하기 7", send: true });
  expect(dequeue(c)).toEqual({ id: "m1", goal: "계산기로 6 곱하기 7", send: true });
});

test("a request from a 도리톡 room keeps the command its result goes back to", () => {
  const c = cfg();
  const job = { id: "m2", goal: "화면 보여줘", send: true, reply: ["doritalk-say", "--as", "m_x"] };
  enqueue(c, job);
  expect(dequeue(c)).toEqual(job);
});

test("any step in a macOS permission prompt or System Settings waits for 도리방, even 허용 or 확인", async () => {
  const c = cfg();
  expect(await submit(c, { app: "UserNotificationCenter", steps: ["허용"] }, false, false, {})).toBe("held");
  expect(await submit(c, { app: "시스템 설정", steps: ["확인"] }, false, false, {})).toBe("held");
  expect(await submit(c, { app: "계산기", steps: ["확인"] }, false, false, {})).toBe("queued");
});

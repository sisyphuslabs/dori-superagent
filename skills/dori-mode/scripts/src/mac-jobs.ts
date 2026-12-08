/**
 * Mac tasks end to end: run one on the engine and tell 도리방 with the before/after photos, hold a dangerous one
 * for the owner's button, and queue work for the 맥손 tab. The engine refuses to start as a launchd job (it must be a
 * child of the app holding the computer-use grants, Herdr), so anything not already inside Herdr queues instead.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dorichatBot } from "./dorichat-bot.ts";
import type { DoriConfig } from "./config.ts";
import { sendCmd } from "./browser-bridge.ts";
import { approvalText, dangerousSteps, isConsentApp, type MacTask, macCallback, reportText } from "./mac.ts";
import { enginePath, foregroundGranted, openEngine } from "./mac-engine.ts";
import { type RunResult, runTask } from "./mac-run.ts";
import type { ThinkConfig } from "./mac-think.ts";
import { codeAgain } from "./mac-code.ts";
import { pressAgain, readPage, type WebItem } from "./mac-web.ts";
import { smsDeps } from "./sms.ts";

export type MacConfig = {
  /** The engine binary; the newest one OmO installed when unset. */
  readonly engine?: string;
  /** One wait for the owner (ms) and how many a task may spend. */
  readonly waitMs?: number;
  readonly maxWaits?: number;
  /** The models the head asks (mac-think.ts). */
  readonly think?: ThinkConfig;
  /**
   * A request's own message goes out without the 진행 button: a send (Return or a 보내기 button) whose field shows exactly
   * what the task typed. Pay, delete, post and upload are still held (지브 결정 2026-11-26).
   */
  readonly autoSend?: boolean;
  /** An owner's request may press inside System Settings without 진행 (지브 2026-12-02); passwords stay the owner's. */
  readonly settingsFree?: boolean;
  /** How long a task waits for the owner to type the Mac password (ms, 1 min by default; then the sheet is closed with Escape). */
  readonly passwordWaitMs?: number;
  /** The page inside Telegram where the owner types the Mac password (mac-password.ts). */
  readonly passwordPage?: string;
};
type TaskJob = { readonly id: string; readonly task: MacTask; readonly send: boolean };
/** A queued job is a task with its steps, or a spoken request the head works out (mac-do.ts). */
export type Job =
  | TaskJob
  | { readonly id: string; readonly goal: string; readonly send: boolean; readonly reply?: readonly string[] };

export const macConfig = (config: DoriConfig): MacConfig => (config as { mac?: MacConfig }).mac ?? {};
export const macDir = (config: DoriConfig, ...parts: string[]): string => {
  const dir = join(config.stateDir, "mac");
  mkdirSync(join(dir, "queue"), { recursive: true });
  mkdirSync(join(dir, "pending"), { recursive: true });
  mkdirSync(join(dir, "consent"), { recursive: true });
  return join(dir, ...parts);
};
export const stopPath = (config: DoriConfig): string => macDir(config, "stop");
export const isStopped = (config: DoriConfig): boolean => existsSync(stopPath(config));
export const newId = (now = new Date()): string =>
  `m${now.getTime().toString(36)}${Math.floor(Math.random() * 1296).toString(36)}`;
/** Inside a Herdr terminal the engine can start right here. */
export const inHerdr = (env = process.env): boolean => Boolean(env["HC_TERMINAL_ID"] ?? env["HERDR_PANE_ID"]);

/** Milliseconds since the last keyboard or mouse input (IOHIDSystem's HIDIdleTime); 0 when it cannot be read. */
export const hidIdleMs = (): number => {
  const out = Bun.spawnSync(["ioreg", "-c", "IOHIDSystem", "-d", "4"]).stdout.toString();
  const ns = /"HIDIdleTime" = (\d+)/.exec(out)?.[1];
  return ns ? Number(BigInt(ns) / 1_000_000n) : 0;
};

export const execute = async (config: DoriConfig, task: MacTask, photos = true): Promise<RunResult> => {
  if (task.web) {
    if (isStopped(config)) return { ok: false, shown: [], note: '도리방 "멈춰"로 멈췄어요', waited: 0 };
    const b = (cmd: Parameters<typeof sendCmd>[1]) => sendCmd(config, cmd);
    const { code } = task.web;
    const stop = () => isStopped(config);
    const again = code
      ? codeAgain(b, task.web, {
          ...smsDeps(config, code.since, stop),
          from: code.from,
          stillEmpty: async (tabId: number, ref: string) => {
            const same = (i: WebItem) => i.ref === ref && i.label === task.web?.label && i.kind === task.web?.kind;
            const box = (await readPage(b, tabId))?.items.filter(same)[0];
            return box ? box.filled !== true : false;
          },
        })
      : pressAgain(b, task.web);
    const r = await again.catch((e: unknown) => ({
      ok: false,
      note: `도리 손 다리에 못 붙었어요: ${e instanceof Error ? e.message : String(e)}`,
    }));
    return { ok: r.ok, shown: [], note: r.note, waited: 0 };
  }
  const c = macConfig(config);
  const path = enginePath(c.engine);
  if (!path) return { ok: false, shown: [], note: "OmO 화면 엔진을 못 찾았어요", waited: 0 };
  const { engine, caps } = await openEngine(path);
  try {
    if (caps.screenLocked || caps.displayAsleep)
      return { ok: false, shown: [], note: "맥 화면이 잠겨 있거나 꺼져 있어요", waited: 0 };
    return await runTask(engine, task, {
      stopped: () => isStopped(config),
      sleep: (ms) => Bun.sleep(ms),
      waitMs: c.waitMs ?? 10_000,
      maxWaits: c.maxWaits ?? 30,
      photos,
      ownerIdleMs: hidIdleMs,
      foregroundGrant: () => foregroundGranted(engine),
    });
  } finally {
    await engine.close();
  }
};

/** 도리방 gets the before photo, then the after photo with the report as its caption (text alone when no photo). */
export const report = async (config: DoriConfig, task: MacTask, r: RunResult, head = ""): Promise<void> => {
  const bot = dorichatBot(config);
  const chatId = bot?.cfg.chatId;
  if (!bot || !chatId) return void console.log("MAC_REPORT_SKIPPED no 도리방 bot");
  const text = `${head}${reportText(task, r.ok, r.shown, r.note)}`;
  if (r.before) await bot.tg.sendPhoto({ chatId }, r.before, "before.png", "하기 전");
  if (r.after) await bot.tg.sendPhoto({ chatId }, r.after, "after.png", text);
  else await bot.tg.send({ chatId }, text);
};

export const runAndReport = async (config: DoriConfig, job: TaskJob): Promise<RunResult> => {
  const r = await execute(config, job.task);
  console.log(`MAC_RESULT ${job.id} ok=${r.ok} waited=${r.waited} ${r.note}`.trim());
  if (job.send) await report(config, job.task, r);
  return r;
};

let queued = 0;
/** Named by time, then by order within this process, so jobs queued in the same millisecond keep their order. */
export const enqueue = (config: DoriConfig, job: Job): void =>
  writeFileSync(
    macDir(config, "queue", `${Date.now()}-${String(queued++).padStart(6, "0")}-${job.id}.json`),
    JSON.stringify(job),
  );

/** Takes the oldest queued job off the queue (a crash loses it rather than pressing twice). */
export const dequeue = (config: DoriConfig): Job | undefined => {
  const name = readdirSync(macDir(config, "queue"))
    .filter((f) => f.endsWith(".json"))
    .sort()[0];
  if (!name) return undefined;
  const path = macDir(config, "queue", name);
  const job = JSON.parse(readFileSync(path, "utf8")) as Job;
  rmSync(path);
  return job;
};

export type Submitted = "held" | "queued" | { readonly result: RunResult };

/** A dangerous task waits for the owner's 진행 in 도리방; the rest runs here inside Herdr, or queues for 맥손. */
export const submit = async (
  config: DoriConfig,
  task: MacTask,
  send: boolean,
  approved = false,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Submitted> => {
  const id = newId();
  const danger = isConsentApp(task.app) || task.web?.code ? [...task.steps] : dangerousSteps(task.steps);
  if (danger.length && !approved) {
    writeFileSync(macDir(config, "pending", `${id}.json`), JSON.stringify({ id, task, send }));
    const bot = dorichatBot(config);
    if (bot?.cfg.chatId)
      await bot.tg.call("sendMessage", {
        chat_id: bot.cfg.chatId,
        text: approvalText(id, task, danger),
        reply_markup: {
          inline_keyboard: [
            [
              { text: "진행", callback_data: macCallback("go", id) },
              { text: "버리기", callback_data: macCallback("drop", id) },
            ],
          ],
        },
      });
    console.log(`MAC_HELD ${id} ${danger.join(",")}`);
    return "held";
  }
  if (!inHerdr(env)) {
    enqueue(config, { id, task, send });
    console.log(`MAC_QUEUED ${id}`);
    return "queued";
  }
  return { result: await runAndReport(config, { id, task, send }) };
};

/** The owner pressed 진행 (or 버리기) on a held task: it goes to 맥손's queue, or is dropped. */
export const decidePending = (config: DoriConfig, id: string, go: boolean): boolean => {
  const path = macDir(config, "pending", `${id}.json`);
  if (!existsSync(path)) return false;
  const job = JSON.parse(readFileSync(path, "utf8")) as Job;
  rmSync(path);
  if (go) enqueue(config, job);
  return true;
};

type Say = (text: string, markup?: unknown) => Promise<void>;
const sayDorichat =
  (config: DoriConfig): Say =>
  async (text, reply_markup) => {
    const bot = dorichatBot(config);
    if (bot?.cfg.chatId)
      await bot.tg.call("sendMessage", { chat_id: bot.cfg.chatId, text, ...(reply_markup ? { reply_markup } : {}) });
  };
const solvedPath = (config: DoriConfig, id: string): string => {
  mkdirSync(macDir(config, "solved"), { recursive: true });
  return macDir(config, "solved", id);
};
/** 도리방's 풀었어 on a captcha 맥손 is waiting on. */
export const markSolved = (config: DoriConfig, id: string): void => writeFileSync(solvedPath(config, id), "");

/**
 * A captcha on 맥손's page: 도리방 is asked once, with a 풀었어 button; the task goes on as soon as the page no longer
 * shows one (a press of 풀었어 checks again at once), and gives up after `waitMs` (10 minutes) or on 멈춰.
 */
export const waitCaptcha = async (
  config: DoriConfig,
  url: string,
  stillUp: () => Promise<boolean>,
  o: { say?: Say; waitMs?: number; tickMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<boolean> => {
  const say = o.say ?? sayDorichat(config);
  const sleep = o.sleep ?? ((ms: number) => Bun.sleep(ms));
  const id = newId();
  await say(
    `🧩 맥손이 쓰는 사파리 탭에 캡챠가 떴어요: ${url}\n사파리에서 그 탭을 열어 풀고 [풀었어]를 눌러 주세요(10분 기다려요).`,
    {
      inline_keyboard: [[{ text: "풀었어", callback_data: macCallback("solved", id) }]],
    },
  );
  let nagged = false;
  for (let left = o.waitMs ?? 600_000; left > 0; left -= o.tickMs ?? 3_000) {
    await sleep(o.tickMs ?? 3_000);
    if (isStopped(config)) return false;
    const pressed = existsSync(solvedPath(config, id));
    if (pressed) rmSync(solvedPath(config, id), { force: true });
    if (!(await stillUp())) {
      await say("캡챠가 풀렸어요. 맥손이 이어서 할게요");
      return true;
    }
    if (pressed && !nagged) {
      nagged = true;
      await say("아직 그 탭에 캡챠가 보여요. 다 풀리면 알아서 이어서 해요");
    }
  }
  await say("캡챠가 10분 동안 안 풀려서 맥손이 멈췄어요");
  return false;
};

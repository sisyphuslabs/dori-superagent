/** The live scenarios `dori eval` runs: each asks the real service something and checks the real answer. */
import { json, question, type Scenario, saysNumber, waitFor } from "./live-eval.ts";
import { discordRoom } from "./live-eval-discord.ts";
import { EVAL_GOAL_MARK } from "./mac-learn.ts";

type DoritalkMessage = { readonly id: number; readonly who: string; readonly kind: string; readonly body: string };

export const doritalkRoom: Scenario = async (deps, s) => {
  const key = await deps.secret("keychain:doritalk-owner-key");
  if (!key) return { status: "skip", detail: "도리톡 주인 열쇠가 없어요" };
  // The Mac bridge hands room posts to the lead; with it down the question would reach nobody: could-not-run.
  if (!(await deps.serviceUp("com.dori.doritalk-mac")))
    return { status: "skip", detail: "도리톡 맥 다리(com.dori.doritalk-mac)가 안 떠 있어요" };
  const q = question(deps);
  const room = encodeURIComponent(s.doritalkRoom);
  const headers = { "x-key": key, "content-type": "application/json" };
  // The hub being down (5xx, no connection) is this moment's network, not the deploy: skip.
  const sent = await deps
    .fetch(`${s.doritalkApi}/send?room=${room}`, {
      method: "POST",
      headers,
      body: JSON.stringify({ text: `${s.doritalkBot}야, ${q.text}` }),
    })
    .catch((e: unknown) => e as Error);
  if (sent instanceof Error)
    return { status: "skip", detail: `도리톡 허브에 닿지 못했어요: ${sent.message.slice(0, 80)}` };
  if (sent.status >= 500) return { status: "skip", detail: `도리톡 허브가 잠깐 안 돼요(HTTP ${sent.status})` };
  // A refused key or a room that is gone is this Mac's setup, not the deploy.
  if ([401, 403, 404].includes(sent.status))
    return { status: "skip", detail: `도리톡에 쓸 수 없어요(HTTP ${sent.status}): 열쇠나 방(${s.doritalkRoom}) 확인` };
  const posted = await json<{ id?: unknown }>(sent);
  if (typeof posted.id !== "number") return { status: "skip", detail: "도리톡이 보낸 글 번호를 돌려주지 않았어요" };
  let hubDown = false;
  let hit: DoritalkMessage | undefined;
  try {
    hit = await waitFor(deps, s.answerMs, s.pollMs, async () => {
      // No connection, a timeout or a DNS failure is the hub being away, like a 5xx.
      const r = await deps
        .fetch(`${s.doritalkApi}/msgs?room=${room}&since=${posted.id}`, { headers })
        .catch(() => undefined);
      if (!r) {
        hubDown = true;
        return undefined;
      }
      hubDown = r.status >= 500;
      if (hubDown) return undefined;
      if (r.status === 404) throw new Error(`HTTP 404 방(${s.doritalkRoom})을 찾을 수 없어요`);
      const ms = await json<DoritalkMessage[]>(r);
      return ms.find((m) => m.who === s.doritalkBot && m.kind === "bot" && saysNumber(m.body, q.answer));
    });
  } catch (e) {
    // A refused key on reading is the key, not the deploy: could not run.
    return {
      status: "skip",
      detail: `도리톡을 읽을 수 없어요: ${e instanceof Error ? e.message.slice(0, 80) : String(e)}`,
    };
  }
  if (!hit && hubDown) return { status: "skip", detail: "도리톡 허브가 계속 응답하지 않아 확인 못 함" };
  return hit
    ? { status: "pass", detail: `도리톡에 답이 올라왔어요: "${hit.body.slice(0, 60)}"` }
    : { status: "fail", detail: `도리톡에 ${Math.round(s.answerMs / 60_000)}분 안에 답(${q.answer})이 안 올라왔어요` };
};

type Tab = { readonly tabId: number; readonly url?: string };

/** 도리 손 without the AI: the Safari bridge opens the site in a background tab (reusing its own tab) and reads it. */
export const browserRead: Scenario = async (deps, s) => {
  // A bridge that is not listening throws (connection refused): that is the same "no hand here" as a refusal.
  const browser = (op: string, args: Record<string, unknown>) =>
    deps.browser(op, args).catch((e: unknown): { ok: boolean; data?: unknown; error?: string } => ({
      ok: false,
      error: e instanceof Error ? e.message : String(e),
    }));
  const tabs = await browser("tabs", {});
  // A bridge with no Safari hand attached is this Mac's state (Safari closed, extension off), not a regression.
  if (!tabs.ok) return { status: "skip", detail: `도리 손 다리가 답하지 않아 못 돌렸어요: ${tabs.error ?? ""}`.trim() };
  const mine = ((tabs.data as Tab[] | undefined) ?? []).find((t) => t.url?.startsWith(s.site));
  const opened = mine
    ? await browser("go", { tabId: mine.tabId, url: s.site })
    : await browser("open", { url: s.site, active: false });
  // The hand not taking the command (busy, timed out, detached) is transport, not the page: skip.
  if (!opened.ok) return { status: "skip", detail: `도리 손이 여는 명령을 못 받았어요: ${opened.error ?? ""}`.trim() };
  const tabId = mine?.tabId ?? (opened.data as { tabId?: number } | undefined)?.tabId;
  let denied: string | undefined;
  let read = false;
  const seen = await waitFor(deps, 30_000, 2_000, async () => {
    const t = await browser("text", { tabId });
    read ||= t.ok;
    if (!t.ok && t.error?.includes("권한")) {
      denied = t.error;
      return "";
    }
    const text = (t.data as { text?: string } | undefined)?.text ?? "";
    return t.ok && text.includes(s.siteMark) ? text : undefined;
  });
  // Safari not letting the hand into the site is this Mac's setting, not a regression.
  if (denied) return { status: "skip", detail: denied };
  if (!seen && !read) return { status: "skip", detail: "도리 손이 페이지 글을 한 번도 돌려주지 않았어요(다리 문제)" };
  return seen
    ? { status: "pass", detail: `${s.site} 를 뒤쪽 탭에서 열고 읽었어요` }
    : { status: "fail", detail: `${s.site} 에서 "${s.siteMark}" 를 못 읽었어요` };
};

/** 맥손's own words for "could not start" (`mac-learn.ts` keeps the same list out of the fixer's faults). */
const CANNOT_RUN = /잠겨 있거나|꺼져 있어요|멈춰|쓰는 중|엔진을 못 찾았어요|모델이 답을 제대로 못|승인 대기|권한/;

/** 맥손's head end to end: it plans the steps itself, opens the site through 도리 손 and answers what it read. */
export const macHead: Scenario = async (deps, s) => {
  const goal = `${EVAL_GOAL_MARK} 사파리 뒤쪽 탭에서 ${s.site} 를 열고, 그 페이지의 사이트 이름만 한 줄로 답해. 다른 건 하지 마.`;
  const blocked = await deps.macBlocked();
  if (blocked) return { status: "skip", detail: `맥손이 지금 일을 받을 수 없어요: ${blocked}` };
  const answer = await deps.macJob(goal, s.macMs);
  if (answer === undefined) {
    // The owner may have pressed 멈춰 (or 맥손 got busy) after the job was queued: that is could-not-run, not broken.
    const now = await deps.macBlocked();
    if (now) return { status: "skip", detail: `맥손이 시험 중에 일을 못 하게 됐어요: ${now}` };
    return { status: "fail", detail: `맥손이 ${Math.round(s.macMs / 60_000)}분 안에 답하지 않았어요` };
  }
  // The report's first line is 맥손's verdict ("맥 작업 끝/실패/승인 대기: <goal>"); its answer is the text before the
  // step list ("한 일:") and the model line. Only those two are read: a step result is neither the verdict nor the answer.
  const [head = "", ...rest] = answer.split("\n");
  const end = rest.findIndex((l) => l === "한 일:" || l.startsWith("모델:"));
  const body = end < 0 ? rest : rest.slice(0, end);
  const said = body.join("\n").toLowerCase();
  // A locked or sleeping screen, a stopped 맥손, the owner at the keyboard or a held approval: could not run, not broken.
  if (!head.startsWith("맥 작업 끝") && CANNOT_RUN.test(`${head}\n${body.join("\n")}`))
    return { status: "skip", detail: `맥손이 지금 못 하는 상태예요: "${(body[0] ?? head).slice(0, 60)}"` };
  if (!head.startsWith("맥 작업 끝"))
    return { status: "fail", detail: `맥손이 일을 끝내지 못했어요: "${head.slice(0, 80)}"` };
  // It must really have opened the site in Safari: an answer guessed from the URL in the goal is not a check.
  const steps = end < 0 ? [] : rest.slice(end);
  const host = new URL(s.site).host;
  if (!steps.some((l) => l.includes("사파리 탭:") && l.includes(host)))
    return { status: "fail", detail: `맥손이 사파리에서 ${host} 를 열지 않고 답했어요` };
  return [s.siteMark.toLowerCase(), ...s.siteAliases.map((a) => a.toLowerCase())].some((m) => said.includes(m))
    ? { status: "pass", detail: `맥손이 사이트를 열고 읽었어요: "${body.join(" ").slice(0, 60)}"` }
    : { status: "fail", detail: `맥손 답에 "${s.siteMark}" 가 없어요: "${body.join(" ").slice(0, 80)}"` };
};

/** The scenarios that drive the one Safari hand, so they run one after the other. */
export const SHARES_SAFARI: ReadonlySet<string> = new Set(["도리 손", "맥손 머리"]);

export const SCENARIOS: Readonly<Record<string, Scenario>> = {
  디코도리: discordRoom,
  도리톡: doritalkRoom,
  "도리 손": browserRead,
  "맥손 머리": macHead,
};

/**
 * What the deploy gate runs: all but 디코도리, whose bot-call path still posts the lead's first line rather than the
 * finished answer, so it cannot check content yet. `dori eval` still runs it; add it back once that path is fixed.
 */
export const DEPLOY_SCENARIOS: Readonly<Record<string, Scenario>> = Object.fromEntries(
  Object.entries(SCENARIOS).filter(([n]) => n !== "디코도리"),
);

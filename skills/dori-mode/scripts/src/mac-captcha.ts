import { type Browser, readPage, type WaitCaptcha, type WebDeps, type WebPage } from "./mac-web.ts";

/**
 * A head giving up over a captcha the page check did not know (2026-12-04, naver's 보안을 위해 추가 확인): the owner is
 * asked in 도리방 the same way, and the task goes on once the page reads differently ("solved") or stops ("stop").
 */
const CAPTCHA_WORDS = /캡차|캡챠|captcha|보안문자|자동입력 방지|추가 확인|로봇이 아닙니다/i;
export const askCaptcha = async (
  d: WebDeps,
  tab: number | undefined,
  page: WebPage | undefined,
  reason: string,
  history: { act: string; result: string }[],
): Promise<"solved" | "stop" | undefined> => {
  const b = d.browser;
  if (!b || tab === undefined || !page || !d.waitCaptcha || !CAPTCHA_WORDS.test(reason)) return undefined;
  const same = async () => (await readPage(b, tab))?.text === page.text;
  if (!(await d.waitCaptcha(page.url, same))) return "stop";
  history.push({ act: "캡챠", result: "지브가 풀었어요" });
  return "solved";
};

/**
 * The task's tab as the next question shows it. A captcha is never solved by 맥손: the owner solves it in that tab
 * and presses 풀었어 (지브 결정 2026-12-03); unsolved, the task stops.
 */
export type TabSeen = { readonly page?: WebPage; readonly stop?: string };
export const tabPage = async (
  b: Browser | undefined,
  tab: number | undefined,
  wait: WaitCaptcha | undefined,
  history: { act: string; result: string }[],
): Promise<TabSeen> => {
  if (!b || tab === undefined) return {};
  const page = await readPage(b, tab);
  if (!page?.captcha) return page ? { page } : {};
  const gone = wait && (await wait(page.url, async () => Boolean((await readPage(b, tab))?.captcha)));
  if (!gone) return { stop: `캡챠가 떠서 멈췄어요 (${page.url})` };
  history.push({ act: "캡챠", result: "지브가 풀었어요" });
  const after = await readPage(b, tab);
  return after ? { page: after } : {};
};

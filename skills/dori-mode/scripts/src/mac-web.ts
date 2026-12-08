/**
 * 맥손's web hand: pages in the owner's own Safari through 도리 손 (browser-bridge.ts), in the background (지브 결정
 * 2026-12-03, '나'). A task opens its own tab behind the owner's and touches only that tab, so the tab he is reading
 * stays in front and his logins carry over. A press whose label cannot be taken back waits for 도리방's 진행 like an app
 * press, and only a search box is submitted straight from typing: any other field is sent by its own button.
 */
import type { BrowserCmd, BrowserResult } from "./browser-bridge.ts";
import { allFilledText, codeField } from "./mac-login.ts";
import { dangerousSteps, type MacTask } from "./mac.ts";
import type { ActResult } from "./mac-acts.ts";

export const WEB_OPS = ["open", "go", "click", "type", "scroll", "back", "login", "code"] as const;
export type WebOp = (typeof WEB_OPS)[number];
export type WebAct = {
  readonly do: "web";
  readonly op: WebOp;
  readonly url?: string;
  readonly ref?: string;
  readonly text?: string;
  readonly submit?: boolean;
  /** op code: who texts the code (the service being logged into, as its SMS names itself). */
  readonly from?: string;
};
export type WebItem = {
  readonly ref: string;
  readonly kind: string;
  readonly label: string;
  readonly href?: string;
  readonly disabled?: boolean;
  /** A value field that already has text (content.js says so, never the text): op code leaves it alone. */
  readonly filled?: boolean;
};
export type WebPage = {
  url: string;
  title: string;
  login: boolean;
  captcha: boolean;
  items: readonly WebItem[];
  text: string;
};
export type Browser = (cmd: BrowserCmd) => Promise<BrowserResult>;
export type WebPress = {
  readonly tabId: number;
  readonly url: string;
  readonly label: string;
  readonly kind: string;
  readonly code?: { readonly since: number; readonly from: string; readonly ref: string } | undefined;
};
export const WEB_APP = "Safari";
/** The web actions as the head's question lists them (mac-brain.ts). */
export const WEB_HELP: readonly string[] = [
  '"do":"web","op":"open","url":"https://..."   open a website in a background tab of the owner\'s Safari (도리 손): his',
  "   logins work and his own tab stays in front. Use this for every website; then its page is shown instead of an app",
  '"do":"web","op":"go","url":"https://..."     load another address in that tab',
  '"do":"web","op":"click","ref":"e12"           press a link or button of the page by its ref',
  '"do":"web","op":"type","ref":"e3","text":"..."  type into a field of the page; add "submit":true only for a search box',
  '"do":"web","op":"scroll"   /   "do":"web","op":"back"',
  '"do":"web","op":"login"   a login form on the page: fills it from the owner\'s Apple Passwords (Safari comes to the',
  "   front for that moment); then press the page's login button. Never type a password.",
  '"do":"web","op":"code","from":"네이버"  a code field: after 도리방 진행 types the code that sender texted the owner; "from"',
  "   (required) is the service you log into as its SMS names it. Never type a code from the page text.",
];
/** A web address the model gave, made whole ("news.hada.io" -> "https://news.hada.io"); only http and https, or a
 * System Settings page (x-apple.systempreferences:…), which only shows a page and presses nothing. */
export const webUrl = (v: unknown): string | undefined => {
  if (typeof v !== "string" || !v.trim() || /\s/.test(v.trim())) return undefined;
  if (/^x-apple\.systempreferences:[\w.]+(\?[\w.&=-]+)?$/i.test(v.trim())) return v.trim();
  const u = /^[a-z][a-z0-9+.-]*:/i.test(v.trim()) ? v.trim() : `https://${v.trim()}`;
  return /^https?:\/\/[^/]+\.[^/]+/i.test(u) ? u : undefined;
};
/** A web action from the model's answer; a bad op, url or ref is none. */
export const parseWebAct = (o: Record<string, unknown>): WebAct | undefined => {
  const op = o["op"];
  const url = webUrl(o["url"]);
  if (typeof op !== "string" || !(WEB_OPS as readonly string[]).includes(op)) return undefined;
  const r = o["ref"];
  const ref = typeof r === "string" && /^e\d+$/.test(r.trim()) ? r.trim() : undefined;
  const web = (fields: Omit<WebAct, "do" | "op">): WebAct => ({ do: "web", op: op as WebOp, ...fields });
  if (op === "open" || op === "go") return url && /^https?:/i.test(url) ? web({ url }) : undefined;
  if (op === "click") return ref ? web({ ref }) : undefined;
  if (op === "code") {
    const from = typeof o["from"] === "string" ? o["from"].trim() : "";
    return from && from.length <= 40 ? web({ from }) : web({});
  }
  if (op === "type")
    return ref && typeof o["text"] === "string"
      ? web({ ref, text: o["text"], ...(o["submit"] === true ? { submit: true } : {}) })
      : undefined;
  return web({});
};
const PAGE_MAX = 16_000;
const codeHint = (p: WebPage): string => {
  const { ref, allFilled } = codeField(p);
  if (ref) return '(a code field is here: use op code with "from"; never a code from the page)';
  return allFilled ? "(its code fields already have text: never type into them)" : "";
};
export const webView = (p: WebPage, codeTool = false): string =>
  [
    `Page: ${p.title} <${p.url}>`,
    ...(p.login ? ["(a login form is on this page)"] : []),
    ...(codeTool ? [codeHint(p)].filter(Boolean) : []),
    ...p.items.map(
      (i) => `- ${i.kind} "${i.label}" [${i.ref}]${i.href ? ` -> ${i.href}` : ""}${i.disabled ? " (disabled)" : ""}`,
    ),
    ...(p.text ? ["Page text:", p.text] : []),
  ]
    .join("\n")
    .slice(0, PAGE_MAX);
export const webSection = (page: string): string =>
  `Web page in this task's Safari tab (도리 손; item "label" [ref] -> link):\n${page}`;
export const webLine = (a: WebAct): string =>
  `사파리 탭: ${a.op}${a.url ? ` ${a.url}` : ""}${a.ref ? ` ${a.ref}` : ""}${a.text !== undefined ? ` "${a.text.slice(0, 40)}"` : ""}${a.submit ? " (검색)" : ""}`;
/** A turn the head spent on the task's Safari tab (its line starts as webLine writes it). */
export const webTurn = (t: { readonly act: string }): boolean => t.act.startsWith("사파리 탭:");
/** A "done" for a website no page was ever read from is made up (2026-12-04: every open had failed, and the head
 * answered with a headline it remembered). It is refused once more like a failed step.
 */
export const NO_PAGE = {
  act: "(끝이라고 함)",
  result: "이 일의 사이트 페이지를 아직 못 읽었어요. 읽기 전엔 끝이 아니에요",
};
/** A search box may be submitted on its own; a chat box or a comment field may not. */
export const readPage = async (b: Browser, tabId: number): Promise<WebPage | undefined> => {
  const r = await b({ op: "snapshot", args: { tabId } });
  const d = r.data as Partial<WebPage> | undefined;
  return r.ok && d && Array.isArray(d.items) ? (d as WebPage) : undefined;
};
export const searchField = (i: WebItem): boolean =>
  i.kind === "input:search" || /검색|search|찾기|query/i.test(i.label);
export const samePage = (a: string, b: string): boolean => a.split("#")[0] === b.split("#")[0];
const why = (r: BrowserResult): string => r.error ?? "도리 손이 답을 안 했어요";

export type WebCtx = {
  /** Unset when 도리 손 is not wired in: every web action then fails. */
  readonly browser?: Browser | undefined;
  /** The tab this task opened; unset until its first web open. */
  readonly tab?: number | undefined;
  /** The page of that tab as the model was shown it this turn: refs belong to that reading. */
  readonly page?: WebPage | undefined;
  readonly hold: (task: MacTask) => Promise<void>;
  readonly stopped: () => boolean;
  /** A login with the owner's Apple Passwords on that tab (mac-login.ts), and the verification code from the owner's SMS. */
  readonly login?: ((tabId: number) => Promise<{ ok: boolean; result: string; picked?: true }>) | undefined;
  /** When this task started: a held code fill uses only texts that came after it (unset: no SMS tool). */
  readonly codeSince?: number | undefined;
};
export type WebResult = ActResult & { readonly tab?: number };
export const webCtx = (
  d: WebDeps & Pick<WebCtx, "hold" | "stopped">,
  tab: number | undefined,
  page: WebPage | undefined,
): WebCtx => ({
  browser: d.browser,
  tab,
  page,
  hold: d.hold,
  stopped: d.stopped,
  login: d.login,
  codeSince: d.codeSince,
});

export const doWeb = async (act: WebAct, ctx: WebCtx): Promise<WebResult> => {
  if (ctx.stopped()) return { ok: false, result: "", end: { text: '도리방 "멈춰"로 멈췄어요', held: false } };
  if (!ctx.browser) return { ok: false, result: "도리 손(사파리 확장)이 연결돼 있지 않아요" };
  const c = { ...ctx, browser: ctx.browser };
  if (act.op === "open") {
    const r = await c.browser({ op: "open", args: { url: act.url, active: false } });
    const tab = (r.data as { tabId?: number } | undefined)?.tabId;
    return r.ok && tab !== undefined
      ? { ok: true, result: "사파리 뒤쪽 탭에 열었음", tab }
      : { ok: false, result: `못 열었어요: ${why(r)}` };
  }
  if (c.tab === undefined)
    return { ok: false, result: "먼저 web open 으로 이 일의 탭을 여세요 (지브가 보는 탭은 안 건드려요)" };
  const tabId = c.tab;
  if (act.op === "code") {
    const field = c.page ? codeField(c.page) : {};
    const item = c.page?.items.find((i) => i.ref === field.ref);
    if (c.codeSince === undefined) return { ok: false, result: "문자 도구가 연결돼 있지 않아요" };
    if (!act.from) return { ok: false, result: '"from" 에 로그인하는 서비스 이름(문자 보낸 이)을 넣어야 해요' };
    if (field.allFilled) return { ok: false, result: allFilledText() };
    if (!item || !c.page) return { ok: false, result: "이 페이지엔 인증번호 칸이 없어요" };
    const code = { since: c.codeSince, from: act.from, ref: item.ref };
    const steps = [`인증번호 넣기: ${item.label}`];
    await c.hold({ app: WEB_APP, steps, web: { tabId, url: c.page.url, label: item.label, kind: item.kind, code } });
    const text = `"${act.from}" 문자 속 인증번호를 "${item.label}" 칸에 넣는 건 도리방 승인을 기다려요`;
    return { ok: false, result: "승인 대기", end: { text, held: true } };
  }
  if (act.op === "login") {
    if (!c.page?.login) return { ok: false, result: "이 페이지엔 로그인 칸이 없어요" };
    if (!c.login) return { ok: false, result: "로그인 도구가 연결돼 있지 않아요" };
    // The list is up in Safari for the owner to press; the task stops here and says so (mac-login.ts).
    const { picked, ...r } = await c.login(tabId);
    return r.ok && !picked ? { ok: false, result: "", end: { text: r.result, held: false } } : r;
  }
  if (act.op === "go" || act.op === "scroll" || act.op === "back") {
    const r = await c.browser({ op: act.op, args: { tabId, ...(act.url ? { url: act.url } : {}) } });
    return r.ok ? { ok: true, result: "했음" } : { ok: false, result: `못 했어요: ${why(r)}` };
  }
  const item = c.page?.items.find((i) => i.ref === act.ref);
  if (!item) return { ok: false, result: `"${act.ref}"는 지금 페이지에 없어요` };
  if (act.op === "type") {
    if (item.kind === "input:password") return { ok: false, result: "암호 칸은 사파리 저장 암호가 채워요" };
    if (act.submit && !searchField(item))
      return { ok: false, result: "검색 칸이 아니면 바로 보내지 않아요: 글만 넣고 그 페이지의 버튼을 누르세요" };
    const r = await c.browser({
      op: "type",
      args: { tabId, ref: item.ref, text: act.text ?? "", submit: Boolean(act.submit) },
    });
    return r.ok ? { ok: true, result: act.submit ? "입력하고 검색함" : "입력함" } : { ok: false, result: why(r) };
  }
  if (dangerousSteps([item.label]).length && c.page) {
    await c.hold({
      app: WEB_APP,
      steps: [item.label],
      web: { tabId, url: c.page.url, label: item.label, kind: item.kind },
    });
    return {
      ok: false,
      result: "승인 대기",
      end: { text: `"${item.label}"은(는) 되돌리기 어려운 버튼이라 도리방 승인을 기다려요`, held: true },
    };
  }
  const r = await c.browser({ op: "click", args: { tabId, ref: item.ref } });
  return r.ok ? { ok: true, result: "눌렀음" } : { ok: false, result: why(r) };
};
/** What the head is given for the web (mac-goal.ts); without a browser every web action fails. */
export type WebDeps = {
  readonly browser?: Browser;
  readonly waitCaptcha?: WaitCaptcha;
  readonly login?: (tabId: number) => Promise<{ ok: boolean; result: string; picked?: true }>;
  readonly codeSince?: number;
};
export type WaitCaptcha = (url: string, stillUp: () => Promise<boolean>) => Promise<boolean>;

/** After 진행: the held press, found again by its label on the same page (refs change with every reading). */
export const pressAgain = async (b: Browser, w: WebPress): Promise<{ ok: boolean; note: string }> => {
  const page = await readPage(b, w.tabId);
  if (!page) return { ok: false, note: "그 사파리 탭을 못 읽었어요 (닫혔거나 도리 손이 꺼졌어요)" };
  if (!samePage(page.url, w.url)) return { ok: false, note: `페이지가 바뀌어서 안 눌렀어요 (${page.url})` };
  const item = page.items.find((i) => i.label === w.label && i.kind === w.kind);
  if (!item) return { ok: false, note: `"${w.label}" 버튼이 페이지에 없어서 안 눌렀어요` };
  const r = await b({ op: "click", args: { tabId: w.tabId, ref: item.ref } });
  return r.ok ? { ok: true, note: `"${w.label}" 눌렀어요` } : { ok: false, note: why(r) };
};

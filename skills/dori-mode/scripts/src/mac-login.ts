/**
 * A login on 맥손's page with the owner's Apple Passwords (지브 결정 2026-12-04): only for that moment Safari comes to
 * the front with the task's tab, the login field is focused and Safari's own Passwords list opens on it. Safari lets no
 * other program pick from that list, so the owner presses his account once and the task stops there, Safari left in
 * front. The password never passes through dori. It waits while the owner is using the Mac; when the list cannot be
 * opened, the app that was in front is brought back.
 */
import type { Browser } from "./mac-web.ts";
import type { Engine } from "./mac-engine.ts";
import { findRef, type Win } from "./mac.ts";
import { OWNER_IDLE_MS } from "./mac-run.ts";
import { run } from "./run.ts";

export type LoginDeps = {
  readonly browser: Browser;
  readonly sleep: (ms: number) => Promise<void>;
  readonly stopped: () => boolean;
  /** Since the owner last touched the keyboard or mouse. */
  readonly ownerIdleMs: () => number;
  readonly waitMs: number;
  readonly maxWaits: number;
  /** Brings Safari itself to the front: the extension's window focus works only inside Safari (2026-12-04). */
  readonly activate: () => Promise<void>;
  /** The front app's bundle id; the engine's focused flag missed it (2026-12-04). */
  readonly frontApp: () => Promise<string | undefined>;
  /** One real left click at a point, the pointer put back after (지브 허락 2026-12-04, only for the account row). */
  readonly click?: (x: number, y: number) => Promise<void>;
};
/** `front`: the bundle id of the app that was in front, to bring back when the task ends. */
export type LoginResult = {
  readonly ok: boolean;
  readonly result: string;
  readonly front?: string;
  /** The account was picked and the fields are filled: the task goes on with the page. */
  readonly picked?: true;
};

export const PASSWORDS_MENU = ["편집", "자동 완성", "암호…"] as const;
export const AUTOFILL_BUTTON = "암호 자동 완성";
const SAFARI_ID = "com.apple.Safari";
const OPENED = "사파리 암호 목록을 열어 뒀어요. 맥에서 지브 계정을 한 번 눌러 주세요";
const forOwner = (a: Account): string =>
  `사파리에 ${a.site} 암호 목록을 열어 뒀어요. 맥에서 ${a.name} 계정을 한 번 눌러 주세요 (사파리가 다른 프로그램이 대신 고르는 걸 막아요)`;

export type Account = { readonly ref: string; readonly name: string; readonly site: string };
/**
 * The accounts in Safari's AutoFill list, a small untitled window of its own the head never looks at (2026-12-04,
 * nid.naver.com: "lsh5854 / nid.naver.com", an empty row, "다른 암호…"). An account row shows its name and its site.
 */
export const accountsIn = (snapshot: string): Account[] => {
  if (!/table "[^"]*자동 완성"/.test(snapshot)) return [];
  const out: Account[] = [];
  let cell: { ref: string; texts: string[] } | undefined;
  const flush = (): void => {
    const [name, site] = cell?.texts ?? [];
    if (cell && name && site && cell.texts.length === 2) out.push({ ref: cell.ref, name, site });
  };
  for (const line of snapshot.split("\n")) {
    const c = /- cell \[ref=(e\d+)\]/.exec(line);
    if (c?.[1]) {
      flush();
      cell = { ref: c[1], texts: [] };
      continue;
    }
    const t = /- statictext \[ref=e\d+\]: "([^"]*)"/.exec(line);
    if (t?.[1] !== undefined && cell) cell.texts.push(t[1]);
  }
  flush();
  return out;
};

export const safariToFront = async (): Promise<void> =>
  void (await run(["open", "-a", "Safari"], { timeoutMs: 10_000 }));
export const frontBundle = async (): Promise<string | undefined> => {
  const q = 'tell application "System Events" to get bundle identifier of first process whose frontmost is true';
  const f = await run(["osascript", "-e", q], { timeoutMs: 10_000 });
  return f.code === 0 && f.out.trim() ? f.out.trim() : undefined;
};

/** What the owner is asked to press in the list: the site's one account, or which of several is his to say. */
type Cell = { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
const pick = async (e: Engine, lists: readonly Win[], d: LoginDeps): Promise<Omit<LoginResult, "front">> => {
  for (const w of lists) {
    const snap = (
      (await e.call("ax.snapshot", { target: w.id, opts: { all: true, maxNodes: 300 } })).result as
        | { text?: string }
        | undefined
    )?.text;
    const accounts = snap ? accountsIn(snap) : [];
    if (accounts.length > 1)
      return {
        ok: false,
        result: `이 사이트 계정이 여럿이에요(${accounts.map((a) => a.name).join(", ")}): 지브가 골라야 해요`,
      };
    const [one] = accounts;
    if (!one) continue;
    // Safari's list takes no AX pick: AXPress, AXConfirm, AXPick and a Return through System Events all left the
    // fields empty; a real click on the row filled them (2026-12-04, nid.naver.com). The click is made only on the
    // list's first row when that row is the site's one account and the owner is not using the Mac; else he presses.
    const cells =
      ((await e.call("ax.query", { target: w.id, query: { role: "cell" } })).result as Cell[] | undefined) ?? [];
    const first = snap && /- cell \[ref=(e\d+)\]/.exec(snap)?.[1] === one.ref ? cells[0] : undefined;
    if (!first || !d.click || d.ownerIdleMs() < OWNER_IDLE_MS) return { ok: true, result: forOwner(one) };
    await d.click(first.x + first.width / 2, first.y + first.height / 2);
    await d.sleep(800);
    const still = ((await e.call("windows")).result as Win[] | undefined)?.some((x) => x.id === w.id);
    return still
      ? { ok: true, result: forOwner(one) }
      : {
          ok: true,
          picked: true,
          result: `암호 앱의 ${one.name}(${one.site})로 칸을 채웠어요. 이제 페이지의 로그인 버튼을 누르세요`,
        };
  }
  return { ok: true, result: OPENED };
};

/** The real click helper, built once from ops/host/hand-click.swift. */
export const handClick = async (x: number, y: number): Promise<void> => {
  const bin = `${process.env["HOME"]}/.dori-superagent/bin/hand-click`;
  if (!(await Bun.file(bin).exists()))
    await run(["swiftc", "-O", `${import.meta.dir}/../../../../ops/host/hand-click.swift`, "-o", bin], {
      timeoutMs: 180_000,
    });
  await run([bin, String(Math.round(x)), String(Math.round(y))], { timeoutMs: 10_000 });
};

export const loginFront = async (e: Engine, tabId: number, d: LoginDeps): Promise<LoginResult> => {
  for (let i = 0; d.ownerIdleMs() < OWNER_IDLE_MS; i++) {
    if (i >= d.maxWaits || d.stopped()) return { ok: false, result: "지브가 맥을 쓰는 중이라 로그인을 미뤘어요" };
    await d.sleep(d.waitMs);
  }
  const windows = async (): Promise<Win[]> => ((await e.call("windows")).result as Win[] | undefined) ?? [];
  const front = await d.frontApp();
  await d.activate();
  const shown = await d.browser({ op: "focus", args: { tabId } });
  if (!shown.ok) return { ok: false, result: `그 탭을 앞으로 못 꺼냈어요: ${shown.error ?? ""}`.trim() };
  const field = await d.browser({ op: "focusLogin", args: { tabId } });
  if (!field.ok)
    return { ok: false, result: `로그인 칸을 못 찾았어요: ${field.error ?? ""}`.trim(), ...(front ? { front } : {}) };
  await d.sleep(600);
  // The focused login field carries Safari's own "암호 자동 완성" button (the key): pressed, it opens the Passwords
  // list. The menu is the fallback; the engine refuses a menu while Safari has another window open (2026-12-04).
  const back = front && front !== SAFARI_ID ? { front } : {};
  // Focusing the field can bring Safari's list up by itself, and the key button then closes it again (2026-12-04):
  // a list already up is used first, and after a press every Safari window is looked in, not only new ones.
  const safariWins = async (): Promise<Win[]> => (await windows()).filter((x) => x.app === "Safari");
  const up = await pick(e, await safariWins(), d);
  if (up.result !== OPENED) return up.ok && !up.picked ? up : { ...up, ...back };
  for (const w of await safariWins()) {
    const snap = (
      (await e.call("ax.snapshot", { target: w.id, opts: { all: true, maxNodes: 800 } })).result as
        | { text?: string }
        | undefined
    )?.text;
    const key = snap ? findRef(snap, AUTOFILL_BUTTON) : undefined;
    if (!key) continue;
    const r = await e.call("ax.perform", { ref: key, action: "AXPress" });
    if (r.error) continue;
    // The list window can take a few seconds to come up.
    for (let i = 0; ; i++) {
      await d.sleep(600);
      const got = await pick(e, await safariWins(), d);
      if (got.result !== OPENED || i >= 5) return got.ok && !got.picked ? got : { ...got, ...back };
    }
  }
  const safari = (await windows()).find((w) => w.app === "Safari" && w.focused);
  const r = safari ? await e.call("menus.select", { windowId: safari.id, path: [...PASSWORDS_MENU] }) : undefined;
  return r && !r.error
    ? { ok: true, result: OPENED }
    : { ok: false, result: `암호 목록을 못 열었어요: ${r?.error?.message ?? "사파리 창이 앞에 안 나왔어요"}`, ...back };
};

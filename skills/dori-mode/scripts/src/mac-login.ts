/**
 * A login on 맥손's page with the owner's Apple Passwords (지브 결정 2026-12-04): only for that moment Safari comes to
 * the front with the task's tab, the login field is focused and Safari's own 편집 > 자동 완성 > 암호… list opens. The
 * head then picks his account in that list by name; the Mac password or Touch ID sheet is his ([🔐]). The password
 * never passes through dori. It waits while the owner is using the Mac, and the app that was in front is brought back
 * when the task ends.
 */
import type { Browser } from "./mac-web.ts";
import type { Engine } from "./mac-engine.ts";
import type { Win } from "./mac.ts";
import { OWNER_IDLE_MS } from "./mac-run.ts";

export type LoginDeps = {
  readonly browser: Browser;
  readonly sleep: (ms: number) => Promise<void>;
  readonly stopped: () => boolean;
  /** Since the owner last touched the keyboard or mouse. */
  readonly ownerIdleMs: () => number;
  readonly waitMs: number;
  readonly maxWaits: number;
};
export type LoginResult = { readonly ok: boolean; readonly result: string; readonly front?: string };

export const PASSWORDS_MENU = ["편집", "자동 완성", "암호…"] as const;

export const loginFront = async (e: Engine, tabId: number, d: LoginDeps): Promise<LoginResult> => {
  for (let i = 0; d.ownerIdleMs() < OWNER_IDLE_MS; i++) {
    if (i >= d.maxWaits || d.stopped()) return { ok: false, result: "지브가 맥을 쓰는 중이라 로그인을 미뤘어요" };
    await d.sleep(d.waitMs);
  }
  const windows = async (): Promise<Win[]> => ((await e.call("windows")).result as Win[] | undefined) ?? [];
  const front = (await windows()).find((w) => w.focused)?.app;
  const shown = await d.browser({ op: "focus", args: { tabId } });
  if (!shown.ok) return { ok: false, result: `그 탭을 앞으로 못 꺼냈어요: ${shown.error ?? ""}`.trim() };
  const field = await d.browser({ op: "focusLogin", args: { tabId } });
  if (!field.ok)
    return { ok: false, result: `로그인 칸을 못 찾았어요: ${field.error ?? ""}`.trim(), ...(front ? { front } : {}) };
  await d.sleep(600);
  const safari = (await windows()).find((w) => w.app === "Safari" && w.focused);
  const r = safari ? await e.call("menus.select", { windowId: safari.id, path: [...PASSWORDS_MENU] }) : undefined;
  const back = front && front !== "Safari" ? { front } : {};
  return r && !r.error
    ? { ok: true, result: "암호 앱 목록을 열었어요. Safari 화면에서 지브 계정을 이름으로 고르세요", ...back }
    : { ok: false, result: `암호 목록을 못 열었어요: ${r?.error?.message ?? "사파리 창이 앞에 안 나왔어요"}`, ...back };
};

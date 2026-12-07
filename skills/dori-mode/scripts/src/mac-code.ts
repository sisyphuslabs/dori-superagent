/** After 진행: a held verification-code fill (mac-web.ts op code), typed only on the page and field the owner approved. */
import { type CodeDeps, codeField, fillCode } from "./mac-login.ts";
import { type Browser, readPage, samePage, type WebPress } from "./mac-web.ts";

export const codeAgain = async (
  b: Browser,
  w: WebPress,
  d: Omit<CodeDeps, "browser"> & { readonly from: string },
): Promise<{ ok: boolean; note: string }> => {
  const page = await readPage(b, w.tabId);
  if (!page) return { ok: false, note: "그 사파리 탭을 못 읽었어요 (닫혔거나 도리 손이 꺼졌어요)" };
  if (!samePage(page.url, w.url)) return { ok: false, note: `페이지가 바뀌어서 인증번호를 안 넣었어요 (${page.url})` };
  const ref = codeField(page);
  const item = page.items.find((i) => i.ref === ref && i.label === w.label);
  if (!item) return { ok: false, note: `"${w.label}" 칸이 페이지에 없어서 안 넣었어요` };
  const r = await fillCode(w.tabId, item.ref, item.label, { ...d, browser: b });
  return { ok: r.ok, note: r.result };
};

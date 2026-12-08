/** After 진행: a held verification-code fill (mac-web.ts op code), typed only on the page and field the owner approved. */
import { allFilledText, type CodeDeps, codeField, fillCode } from "./mac-login.ts";
import { type Browser, readPage, samePage, type WebItem, type WebPress } from "./mac-web.ts";

/** The approved box, found again by its ref and its name and kind (refs shift when the page re-renders). */
const heldBox = (page: { readonly items: readonly WebItem[] }, w: WebPress, ref: string) =>
  page.items.filter((i) => i.ref === ref && i.label === w.label && i.kind === w.kind)[0];

export const codeAgain = async (
  b: Browser,
  w: WebPress,
  d: Omit<CodeDeps, "browser"> & { readonly from: string },
): Promise<{ ok: boolean; note: string }> => {
  const held = w.code?.ref;
  if (!held) return { ok: false, note: "인증번호 칸 승인 정보가 없어요" };
  const page = await readPage(b, w.tabId);
  if (!page) return { ok: false, note: "그 사파리 탭을 못 읽었어요 (닫혔거나 도리 손이 꺼졌어요)" };
  if (!samePage(page.url, w.url)) return { ok: false, note: `페이지가 바뀌어서 인증번호를 안 넣었어요 (${page.url})` };
  const approved = heldBox(page, w, held);
  if (!approved) return { ok: false, note: `"${w.label}" 칸을 다시 찾지 못했어요 (페이지가 다시 그려졌어요)` };
  if (approved.filled === true) return { ok: false, note: allFilledText(w.label) };
  if (codeField({ items: [approved] }).ref !== approved.ref)
    return { ok: false, note: `"${w.label}" 칸이 더 이상 인증번호 칸이 아니에요` };
  const stillEmpty = async (tabId: number) => {
    const read = await readPage(b, tabId);
    const box = read ? heldBox(read, w, held) : undefined;
    return box ? box.filled !== true : false;
  };
  const r = await fillCode(w.tabId, approved.ref, approved.label, { ...d, browser: b, stillEmpty });
  return { ok: r.ok, note: r.result };
};

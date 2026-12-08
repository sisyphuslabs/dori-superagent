import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// Safari's page side of 도리 손, run as a page script in a page-less runtime: a filled field comes back as filled:true
// with none of its text, a value field's text never names it, and a named one (wrapping label) keeps its name.
const CONTENT = resolve(import.meta.dir, "../safari-ext/ext/content.js");

const RUNNER = `
const el = (f) => ({
  tagName: f.tagName,
  type: f.type,
  value: f.value || "",
  innerText: "",
  closest: () => (f.attrs && f.attrs.wrap ? { innerText: f.attrs.wrap } : null),
  placeholder: f.attrs && f.attrs.placeholder,
  disabled: false,
  isConnected: true,
  getAttribute: (n) => (f.attrs && n in f.attrs ? f.attrs[n] : null),
  getBoundingClientRect: () => ({ width: 10, height: 10 }),
});
const boxes = JSON.parse(process.env.DORI_BOXES);
const els = boxes.map(el);
globalThis.window = globalThis;
globalThis.location = { href: "https://nid.naver.com/verify" };
globalThis.document = {
  title: "t",
  body: { innerText: "" },
  querySelectorAll: (q) => (q.includes("a[href],button") ? els : []),
};
globalThis.getComputedStyle = () => ({ visibility: "visible", display: "block" });
globalThis.browser = {
  runtime: { onMessage: { addListener: (f) => (globalThis.listen = f), removeListener: () => undefined } },
};
await import(process.env.DORI_CONTENT);
const snap = await globalThis.listen({ op: "snapshot" });
console.log(JSON.stringify({ items: snap.items }));
`;

const snapshotOf = async (boxes: Record<string, unknown>[]) => {
  const dir = mkdtempSync(join(tmpdir(), "dori-content-"));
  try {
    const runner = join(dir, "runner.mjs");
    writeFileSync(runner, RUNNER);
    const proc = Bun.spawn(["bun", runner], {
      env: { ...process.env, DORI_CONTENT: CONTENT, DORI_BOXES: JSON.stringify(boxes) },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    expect(await proc.exited).toBe(0);
    expect(err).toBe("");
    return (JSON.parse(out) as { items: Record<string, unknown>[] }).items;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const BOXES = [
  { tagName: "LABEL", attrs: { wrap: "인증번호 설명" } },
  { tagName: "INPUT", type: "text", value: "482911", attrs: { wrap: "인증번호 설명" } },
  { tagName: "INPUT", type: "text", value: "482911", attrs: { placeholder: "인증번호" } },
  { tagName: "INPUT", type: "text", value: "", attrs: { placeholder: "인증번호" } },
  { tagName: "INPUT", type: "text", value: "482911", attrs: { name: "otp" } },
  { tagName: "INPUT", type: "submit", value: "402911 확인" },
  { tagName: "TEXTAREA", value: "감사합니다" },
  { tagName: "INPUT", type: "checkbox", value: "on", attrs: { "aria-label": "배송지" } },
  { tagName: "INPUT", type: "radio", value: "기본", attrs: { name: "배송" } },
  { tagName: "BUTTON", attrs: { "aria-label": "확인" } },
];

test("content.js(진짜): 값 있는 칸은 filled: true 만 싣고, 어느 칸의 값도 항목에 남지 않는다", async () => {
  const items = await snapshotOf(BOXES);
  expect(items).toEqual([
    { ref: "e1", kind: "label", label: "인증번호 설명" },
    { ref: "e2", kind: "input:text", label: "인증번호 설명", filled: true },
    { ref: "e3", kind: "input:text", label: "인증번호", filled: true },
    { ref: "e4", kind: "input:text", label: "인증번호" },
    { ref: "e5", kind: "input:text", label: "", filled: true },
    { ref: "e6", kind: "input:submit", label: "402911 확인" },
    { ref: "e7", kind: "textarea", label: "감사합니다" },
    { ref: "e8", kind: "input:checkbox", label: "배송지" },
    { ref: "e9", kind: "input:radio", label: "기본" },
    { ref: "e10", kind: "button", label: "확인" },
  ]);
  expect(JSON.stringify(items)).not.toMatch(/482911/);
  const typed = items.filter((i) => i["kind"] === "input:text").map((i) => i["label"]);
  expect(typed.join(" ")).not.toMatch(/482911/);
  // 이 실행기에서는 칸의 textarea 값이 이름으로 안 읽혀 이름이 빈다(값 자체는 어디에도 안 실린다).
});

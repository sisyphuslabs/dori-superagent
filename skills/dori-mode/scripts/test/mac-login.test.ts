import { expect, test } from "bun:test";

import type { BrowserCmd } from "../src/browser-bridge.ts";
import { parseAct } from "../src/mac-brain.ts";
import type { Engine, Reply } from "../src/mac-engine.ts";
import { accountsIn, loginFront, PASSWORDS_MENU } from "../src/mac-login.ts";
import { doWeb, type WebPage } from "../src/mac-web.ts";

const loginPage: WebPage = {
  url: "https://site.example/login",
  title: "로그인",
  login: true,
  captcha: false,
  items: [{ ref: "e1", kind: "input:email", label: "이메일" }],
  text: "",
};

const setup = (idle: number[], keyButton = true) => {
  const sent: string[] = [];
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  let safariFront = false;
  const engine: Engine = {
    call: async (method: string, params: Record<string, unknown> = {}): Promise<Reply> => {
      calls.push({ method, params });
      if (method === "windows")
        return {
          result: [
            { id: "1", app: "Aside", title: "채팅", focused: !safariFront },
            { id: "2", app: "Safari", title: "로그인", focused: safariFront },
          ],
        };
      if (method === "ax.snapshot")
        return {
          result: {
            text:
              params["target"] === "2" && keyButton
                ? '- textfield [ref=e14] (focused)\n  - button "암호 자동 완성" [ref=e15]'
                : "- textfield [ref=e14]",
          },
        };
      return { result: {} };
    },
    close: async () => undefined,
  };
  const browser = async (c: BrowserCmd) => {
    sent.push(c.op);
    if (c.op === "focus") safariFront = true;
    return { ok: true };
  };
  const waits: number[] = [];
  const deps = {
    browser,
    sleep: async (ms: number) => void waits.push(ms),
    stopped: () => false,
    ownerIdleMs: () => idle.shift() ?? 120_000,
    waitMs: 10,
    maxWaits: 3,
    frontApp: async () => (safariFront ? "com.apple.Safari" : "com.aside.app"),
    activate: async () => {
      sent.push("activate");
      safariFront = true;
    },
  };
  return { engine, sent, calls, waits, deps };
};

test("a login waits while the owner is using the Mac, then opens Apple Passwords on the task's tab in Safari", async () => {
  const s = setup([5_000, 120_000]);
  const r = await loginFront(s.engine, 7, s.deps);
  expect(r.ok).toBe(true);
  expect(r.front).toBeUndefined();
  expect(s.waits[0]).toBe(10);
  expect(s.sent).toEqual(["activate", "focus", "focusLogin"]);
  expect(s.calls.find((c) => c.method === "ax.perform")?.params).toEqual({ ref: "e15", action: "AXPress" });
  expect(s.calls.some((c) => c.method === "menus.select")).toBe(false);
});

test("without Safari's key button on the field, the 편집 > 자동 완성 > 암호… menu opens the list instead", async () => {
  const s = setup([120_000], false);
  expect((await loginFront(s.engine, 7, s.deps)).ok).toBe(true);
  const menu = s.calls.find((c) => c.method === "menus.select");
  expect(menu?.params).toEqual({ windowId: "2", path: [...PASSWORDS_MENU] });
});

test("an owner who keeps using the Mac is never interrupted: the login is put off and Safari stays behind", async () => {
  const s = setup([1, 1, 1, 1, 1]);
  const r = await loginFront(s.engine, 7, s.deps);
  expect(r.ok).toBe(false);
  expect(s.sent).toHaveLength(0);
  expect(s.calls.some((c) => c.method === "menus.select")).toBe(false);
});

test("the head's login is only for a page with a login form, and ends the task asking the owner to press", async () => {
  expect(parseAct('{"do":"web","op":"login"}')).toEqual({ do: "web", op: "login" });
  const base = { browser: async () => ({ ok: true }), hold: async () => undefined, stopped: () => false, tab: 7 };
  const login = async () => ({ ok: true, result: "목록을 열어 뒀어요" });
  const noForm = await doWeb({ do: "web", op: "login" }, { ...base, page: { ...loginPage, login: false }, login });
  expect(noForm.ok).toBe(false);
  expect(noForm.end).toBeUndefined();
  const r = await doWeb({ do: "web", op: "login" }, { ...base, page: loginPage, login });
  expect(r.end).toEqual({ text: "목록을 열어 뒀어요", held: false });
});

test("the accounts are read from Safari's AutoFill list; the empty row and 다른 암호… are not accounts", () => {
  const list = [
    "- scrollarea [ref=e129] app=Safari (focused)",
    '  - table "2개의 결과 자동 완성" [ref=e130]',
    "    - row [ref=e131]",
    "      - cell [ref=e132] (focused)",
    "        - image [ref=e133]",
    '        - statictext [ref=e134]: "lsh5854"',
    '        - statictext [ref=e135]: "nid.naver.com"',
    "    - row [ref=e136]",
    "      - cell [ref=e137] (focused)",
    "    - row [ref=e138]",
    "      - cell [ref=e139] (focused)",
    '        - statictext [ref=e140]: "다른 암호…"',
  ].join("\n");
  expect(accountsIn(list)).toEqual([{ ref: "e132", name: "lsh5854", site: "nid.naver.com" }]);
  expect(accountsIn('- table "설치된 항목" [ref=e1]\n  - cell [ref=e2]\n    - statictext [ref=e3]: "a"')).toEqual([]);
});

test("the site's one account is clicked once on the list's first row, and the task goes on with the page", async () => {
  const clicks: [number, number][] = [];
  let listUp = true;
  const list = [
    "- scrollarea [ref=e1] app=Safari (focused)",
    '  - table "2개의 결과 자동 완성" [ref=e2]',
    "    - row [ref=e3]",
    "      - cell [ref=e4] (focused)",
    '        - statictext [ref=e5]: "lsh5854"',
    '        - statictext [ref=e6]: "nid.naver.com"',
  ].join("\n");
  const engine: Engine = {
    call: async (method: string, params: Record<string, unknown> = {}): Promise<Reply> => {
      if (method === "windows")
        return {
          result: [
            { id: "2", app: "Safari", title: "로그인", focused: true },
            ...(listUp ? [{ id: "9", app: "Safari", title: "", focused: true }] : []),
          ],
        };
      if (method === "ax.snapshot") return { result: { text: params["target"] === "9" ? list : "" } };
      if (method === "ax.query") return { result: [{ x: 100, y: 200, width: 130, height: 42 }] };
      return { result: {} };
    },
    close: async () => undefined,
  };
  const r = await loginFront(engine, 7, {
    browser: async () => ({ ok: true }),
    sleep: async () => undefined,
    stopped: () => false,
    ownerIdleMs: () => 120_000,
    waitMs: 1,
    maxWaits: 1,
    activate: async () => undefined,
    frontApp: async () => "com.aside.app",
    click: async (x, y) => {
      clicks.push([x, y]);
      listUp = false;
    },
  });
  expect(clicks).toEqual([[165, 221]]);
  expect(r.picked).toBe(true);
  expect(r.front).toBe("com.aside.app");
  const base = { browser: async () => ({ ok: true }), hold: async () => undefined, stopped: () => false, tab: 7 };
  const goesOn = await doWeb(
    { do: "web", op: "login" },
    { ...base, page: loginPage, login: async () => ({ ok: true, result: "채웠어요", picked: true as const }) },
  );
  expect(goesOn).toEqual({ ok: true, result: "채웠어요" });
});

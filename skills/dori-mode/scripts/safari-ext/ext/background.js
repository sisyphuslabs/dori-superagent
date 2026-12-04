// 도리 손 (background): asks the Mac's dori bridge for the next command, runs it in Safari, posts the result back.
// The bridge listens on 127.0.0.1 only and takes polls only from an extension origin, so a web page cannot drive it.
const BASE = "http://127.0.0.1:47613";
// DORI_HAND_TOKEN is put on the first line of the built copy by safari-ext/build.sh from the Mac's secrets (never committed).
// When this copy started: after a rebuild Safari can run an old copy too, and the bridge talks to the newest only.
const H = { headers: { "x-dori-hand": DORI_HAND_TOKEN, "x-dori-hand-started": String(Date.now()) } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// The bridge hands an unanswered command out again after 6 s (browser-bridge.ts REHAND_MS), so a load is waited on for
// less than that: a slow page answers early and the next snapshot waits for it, instead of a second tab opening.
const LOAD_MS = 4000;

const tabOf = async (args) => {
  if (args && args.tabId) return browser.tabs.get(args.tabId);
  const [t] = await browser.tabs.query({ active: true, currentWindow: true });
  if (!t) throw new Error("no active tab");
  return t;
};

const loaded = (tabId, ms) =>
  new Promise((resolve) => {
    const done = () => {
      browser.tabs.onUpdated.removeListener(on);
      resolve();
    };
    const on = (id, info) => id === tabId && info.status === "complete" && done();
    browser.tabs.onUpdated.addListener(on);
    setTimeout(done, ms);
  });

// The page side can be missing (a page opened before this copy started) or hang; a hung message used to stop the whole
// loop (2026-12-04). It is waited on for 8 s, then the page script is put in again and asked once more.
const PAGE_MS = 8000;
const ask = (tabId, msg) =>
  Promise.race([
    browser.tabs.sendMessage(tabId, msg),
    sleep(PAGE_MS).then(() => {
      throw new Error("the page did not answer");
    }),
  ]);
const fromPage = (r) => {
  if (r && r.pageError) throw new Error(r.pageError);
  return r;
};
// A site 도리 손 may not touch gets no page script, and putting one in waits on Safari's permission banner forever
// (2026-12-04, after Safari reset 'all websites' to a few sites): it is said at once instead.
const allowed = async (tab) => {
  if (!tab.url || !/^https?:/.test(tab.url)) return false;
  const origin = `${new URL(tab.url).origin}/*`;
  return browser.permissions.contains({ origins: [origin] }).catch(() => true);
};
const inPage = async (args, msg) => {
  const tab = await tabOf(args);
  if (!(await allowed(tab)))
    throw new Error(
      "도리 손이 이 사이트에 들어갈 권한이 없어요 (사파리 설정 > 확장 프로그램 > 도리 손 > 다른 웹사이트: 허용)",
    );
  const first = await ask(tab.id, msg).catch(() => undefined);
  if (first !== undefined) return fromPage(first);
  await Promise.race([browser.tabs.executeScript(tab.id, { file: "content.js" }), sleep(PAGE_MS)]);
  return fromPage(await ask(tab.id, msg));
};

const ops = {
  tabs: async () =>
    (await browser.tabs.query({})).map((t) => ({ tabId: t.id, url: t.url, title: t.title, active: t.active })),
  open: async (a) => {
    // 맥손 opens its tab behind the owner's (active: false), so the page he is reading stays in front.
    const t = await browser.tabs.create({ url: a.url, active: a.active !== false });
    await loaded(t.id, LOAD_MS);
    return { tabId: t.id };
  },
  go: async (a) => {
    const t = await tabOf(a);
    await browser.tabs.update(t.id, { url: a.url });
    await loaded(t.id, LOAD_MS);
    return { tabId: t.id };
  },
  // Only for a login with the owner's Apple Passwords: Safari's AutoFill list opens on the tab in front (mac-login.ts).
  focus: async (a) => {
    const t = await tabOf(a);
    await browser.tabs.update(t.id, { active: true });
    await browser.windows.update(t.windowId, { focused: true });
    return { tabId: t.id };
  },
  focusLogin: (a) => inPage(a, { op: "focusLogin" }),
  snapshot: (a) => inPage(a, { op: "snapshot" }),
  text: (a) => inPage(a, { op: "text", max: a.max }),
  click: async (a) => {
    const r = await inPage(a, { op: "click", ref: a.ref });
    await sleep(800);
    return r;
  },
  type: (a) => inPage(a, { op: "type", ref: a.ref, text: a.text, submit: !!a.submit }),
  scroll: (a) => inPage(a, { op: "scroll", dy: a.dy || 600 }),
  back: (a) => inPage(a, { op: "back" }),
};

const loop = async () => {
  for (;;) {
    try {
      const r = await fetch(`${BASE}/poll`, H);
      if (r.status === 204) continue;
      if (r.status === 410) return;
      if (r.status !== 200) throw new Error(`poll ${r.status}`);
      const c = await r.json();
      const run = ops[c.op];
      const out = run
        ? await run(c.args || {}).then(
            (data) => ({ ok: true, data }),
            (e) => ({ ok: false, error: String((e && e.message) || e) }),
          )
        : { ok: false, error: `unknown op ${c.op}` };
      await fetch(`${BASE}/result`, { ...H, method: "POST", body: JSON.stringify({ id: c.id, ...out }) });
    } catch (e) {
      // Tell the bridge why, so a failure here is visible on the Mac (GET: works even when a POST would not).
      fetch(`${BASE}/log?e=${encodeURIComponent(String((e && e.message) || e)).slice(0, 300)}`, H).catch(() => {});
      await sleep(3000);
    }
  }
};
loop();

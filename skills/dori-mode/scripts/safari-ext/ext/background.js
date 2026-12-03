// 도리 손 (background): asks the Mac's dori bridge for the next command, runs it in Safari, posts the result back.
// The bridge listens on 127.0.0.1 only and takes polls only from an extension origin, so a web page cannot drive it.
const BASE = "http://127.0.0.1:47613";
// DORI_HAND_TOKEN is put on the first line of the built copy by safari-ext/build.sh from the Mac's secrets (never committed).
const H = { headers: { "x-dori-hand": DORI_HAND_TOKEN } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

const inPage = async (args, msg) => browser.tabs.sendMessage((await tabOf(args)).id, msg);

const ops = {
  tabs: async () =>
    (await browser.tabs.query({})).map((t) => ({ tabId: t.id, url: t.url, title: t.title, active: t.active })),
  open: async (a) => {
    const t = await browser.tabs.create({ url: a.url, active: true });
    await loaded(t.id, 20000);
    return { tabId: t.id };
  },
  go: async (a) => {
    const t = await tabOf(a);
    await browser.tabs.update(t.id, { url: a.url });
    await loaded(t.id, 20000);
    return { tabId: t.id };
  },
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

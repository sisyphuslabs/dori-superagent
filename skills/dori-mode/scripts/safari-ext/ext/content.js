(() => {
  // 도리 손 (page side): turns the page into a short numbered list the model can read, and presses or types by number.
  // It never types into a password field: logins use Safari's own saved passwords (지브 결정 2026-12-03). What an item
  // says is decided in this one scope (inside the wrapper below).
  const PICK =
    "a[href],button,input,textarea,select,[role=button],[role=link],[role=tab],[role=menuitem],[onclick],summary,label";
  const CAPTCHA = /recaptcha|hcaptcha|turnstile|challenges\.cloudflare|captcha/i;
  const shown = (e) => {
    const r = e.getBoundingClientRect();
    const s = getComputedStyle(e);
    return r.width > 1 && r.height > 1 && s.visibility !== "hidden" && s.display !== "none";
  };

  const clean = (t) => (!t ? "" : String(t).replace(/\s+/g, " ").trim().slice(0, 70));
  // A value-bearing field's value never names it or leaves it: a filled box would label itself with the typed number,
  // and the value must not leave the page (2026-12-07). It says only whether the box has text, never the text itself.
  const valueField = (e) => {
    if (e.tagName === "INPUT") {
      const text = ["text", "tel", "number", "email", "search", "url", "password", "one-time-code", ""];
      return text.indexOf((e.type || "").toLowerCase()) !== -1;
    }
    return false;
  };
  // A field's name: its aria-label or inner text, else for a text box its <label> (wrapping, or label[for]), its
  // placeholder, title or alt — never its own text or its name attribute (a filled code box would call itself "482911";
  // "otp"/"code" is what a name attribute usually says). Selects and buttons keep the value fallback as before.
  let labelFor = new Map();
  const writtenFor = (e) => {
    const id = e.getAttribute("id");
    const node = labelFor.has(id) ? labelFor.get(id) : e.closest("label");
    return node ? node.innerText : "";
  };
  const labelOf = (e) => {
    const named = e.getAttribute("aria-label") || e.innerText;
    if (named) return clean(named);
    if (valueField(e)) return clean(writtenFor(e) || e.placeholder || e.title || e.alt || "");
    return clean(e.value || writtenFor(e) || e.placeholder || e.title || e.name || e.alt);
  };
  const kindOf = (e) => {
    const tag = e.tagName.toLowerCase();
    if (tag === "input") return `input:${(e.type || "text").toLowerCase()}`;
    return e.getAttribute("role") || tag;
  };
  // One page item: the label and kind the model reads, plus whether a value field already has text so the hand never
  // types over what is there (2026-12-07, op code fills only an empty box).
  const itemOf = (ref, e) => {
    const it = { ref, kind: kindOf(e), label: labelOf(e) };
    if (valueField(e) && e.value !== "") it.filled = true;
    if (e.tagName === "A") it.href = e.href.slice(0, 120);
    if (e.disabled) it.disabled = true;
    return it;
  };
  let refs = new Map();
  const snapshot = () => {
    labelFor = new Map();
    for (const l of document.querySelectorAll("label")) {
      const to = l.getAttribute("for");
      if (to) labelFor.set(to, l);
    }
    refs = new Map();
    const items = [];
    let n = 0;
    for (const e of document.querySelectorAll(PICK)) {
      if (!shown(e) || items.length >= 250) continue;
      const ref = `e${++n}`;
      refs.set(ref, e);
      items.push(itemOf(ref, e));
    }
    const frames = [...document.querySelectorAll("iframe")].map((f) => f.src || "");
    const body = document.body ? document.body.innerText : "";
    return {
      url: location.href,
      title: document.title,
      login: [...document.querySelectorAll("input[type=password]")].some(shown),
      captcha:
        frames.some((s) => CAPTCHA.test(s)) ||
        /just a moment|로봇이 아닙니다|i'm not a robot|보안문자|자동입력 방지|보안을 위해 추가 확인|정답을 입력/i.test(
          `${document.title} ${body.slice(0, 3000)}`,
        ),
      items,
      text: clean(body).length ? body.replace(/\s+\n/g, "\n").slice(0, 1500) : "",
    };
  };
  const el = (ref) => {
    const e = refs.get(ref);
    if (!e || !e.isConnected) throw new Error(`no element ${ref}; take a new snapshot`);
    return e;
  };
  const type = (ref, text, submit) => {
    const e = el(ref);
    if ((e.type || "").toLowerCase() === "password") throw new Error("password fields are filled by Safari, not typed");
    e.focus();
    const proto = e.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const set = Object.getOwnPropertyDescriptor(proto, "value");
    if (set && set.set && (e.tagName === "INPUT" || e.tagName === "TEXTAREA")) set.set.call(e, text);
    else e.textContent = text;
    e.dispatchEvent(new Event("input", { bubbles: true }));
    e.dispatchEvent(new Event("change", { bubbles: true }));
    if (submit) {
      if (e.form && e.form.requestSubmit) e.form.requestSubmit();
      else e.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true }));
    }
    return { typed: true };
  };
  // An error goes back as { pageError } rather than a throw: Safari loses a thrown error on the way back (2026-12-04).
  const handle = async (m) => {
    if (m.op === "snapshot") return snapshot();
    if (m.op === "text") return { url: location.href, text: (document.body?.innerText || "").slice(0, m.max || 8000) };
    if (m.op === "click") {
      const e = el(m.ref);
      e.scrollIntoView({ block: "center" });
      e.click();
      return { clicked: m.ref };
    }
    if (m.op === "type") return type(m.ref, m.text, m.submit);
    if (m.op === "focusLogin") {
      // The account field before the password field, else the password field: Safari fills both from its list.
      const pw = [...document.querySelectorAll("input[type=password]")].find(shown);
      if (!pw) throw new Error("no login field on this page");
      const fields = [...(pw.form || document).querySelectorAll("input")].filter(shown);
      const user = fields
        .slice(0, fields.indexOf(pw))
        .reverse()
        .find((e) => /^(text|email|tel|)$/i.test(e.type || ""));
      (user || pw).focus();
      return { focused: user ? "account" : "password" };
    }
    if (m.op === "scroll") {
      window.scrollBy(0, m.dy);
      return { y: window.scrollY };
    }
    if (m.op === "back") {
      history.back();
      return { back: true };
    }
    throw new Error(`unknown op ${m.op}`);
  };
  const listen = (m) => handle(m).catch((e) => ({ pageError: String((e && e.message) || e) }));
  // A page keeps the listener of an older copy after a rebuild, and that one no longer answers: the newest copy's
  // listener replaces it instead of the page script returning early (2026-12-04).
  const previous = window.__doriHand;
  if (previous)
    try {
      browser.runtime.onMessage.removeListener(previous);
    } catch {}
  window.__doriHand = listen;
  browser.runtime.onMessage.addListener(listen);
})();

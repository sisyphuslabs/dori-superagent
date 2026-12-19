import { expect, test } from "bun:test";
import { dutyTick } from "../src/duty.ts";
import { send } from "../src/inbox.ts";
import { bindLead } from "../src/lead-thread.ts";
import { href } from "./fake.ts";
import { terminal } from "./fake-hc.ts";
import { NOT_READY, setup } from "./inbox-setup.ts";

const ref = href("w1:p1");
const thread = "12345678-1234-1234-1234-123456789abc";
const session = { PI_SESSION_ID: thread, PI_SESSION_CWD: "/work/lead", HERDR_PANE_ID: ref.id };
const receipt = { kind: "ok", thread, delivery_id: "delivery-1" };

test.each(["idle", "done"] as const)("an unbound %s OmO lead never submits the user's draft (#235)", async (status) => {
  const { w, d, lead, count } = setup();
  lead.app = "omo";
  lead.status = status;
  lead.screen = await Bun.file(new URL("./fixtures/screens/omo-draft.txt", import.meta.url)).text();
  if (status === "idle") w.promptFails.set(ref.id, NOT_READY);
  for (const text of ["START", "REPORT", "READY"]) d.store.enqueue(ref, { at: w.clock, from: "demo", text });

  await dutyTick(d);

  expect(lead.received).toEqual([]);
  expect(count(ref.id, "pane", "send-keys")).toBe(0);
  expect(d.store.queued(ref).map((m) => m.text)).toEqual(["START", "REPORT", "READY"]);
});

test("a pre-upgrade typed message is held instead of pressing Enter on the lead's draft", async () => {
  const { d, lead, count } = setup();
  lead.app = "omo";
  d.store.enqueue(ref, { at: 1, from: "demo", text: "old", attempt: { at: 2, state: "typed" } });

  await send(d, "lead", "new", "demo");

  expect(count(ref.id, "pane", "send-keys")).toBe(0);
  expect(d.store.queued(ref)[0]?.attempt?.state).toBe("ambiguous");
});

test("a live herdr terminal running OmO remains protected before its app token appears", async () => {
  const { d, lead } = setup();
  lead.terminal = "term_demo";
  lead.foreground = "omo";
  expect(await send(d, "lead", "notice", "demo")).toBe("QUEUED");
  expect(lead.received).toEqual([]);
});

test("the bound lead receives one ordered control message, never terminal input, after a busy turn", async () => {
  const { w, d, lead } = setup();
  lead.app = "omo";
  lead.status = "working";
  await bindLead(d, session);
  const deliveries: string[] = [];
  w.reviewer = (args) => {
    const [group, verb, id, mode, value, json, separator, body] = args;
    if (
      group !== "thread" ||
      verb !== "send" ||
      id !== thread ||
      mode !== "--mode" ||
      value !== "follow_up" ||
      json !== "--json" ||
      separator !== "--" ||
      !body
    )
      return { code: 1, stdout: "" };
    deliveries.push(body);
    return { code: 0, stdout: JSON.stringify(receipt) };
  };
  expect(await send(d, "lead", "first", "a")).toBe("QUEUED");
  expect(await send(d, ref.id, "second\nline", "b")).toBe("QUEUED");
  expect(deliveries).toEqual([]);
  lead.status = "idle";

  await Promise.all([dutyTick(d), dutyTick(d)]);

  expect(deliveries).toEqual([
    "2 messages arrived while you were busy:\n\n(1) from a:\nfirst\n\n(2) from b:\nsecond\nline",
  ]);
  expect(w.calls.find((c) => c.cmd === "omo")?.cwd).toBe(session.PI_SESSION_CWD);
  expect(lead.received).toEqual([]);
  expect(d.store.queued(ref)).toEqual([]);
});

test("a different pane cannot bind the lead, and replacing its process invalidates a binding", async () => {
  const { w, d, lead } = setup();
  lead.app = "omo";
  await bindLead(d, { ...session, HERDR_PANE_ID: "w1:p2" });
  expect(await send(d, "lead", "first", "demo")).toBe("QUEUED");
  await bindLead(d, session);
  lead.pgid = 2345;

  expect(await send(d, "lead", "second", "demo")).toBe("QUEUED");
  expect(w.calls.filter((c) => c.cmd === "omo")).toEqual([]);
  expect(lead.received).toEqual([]);
});

test.each(["", JSON.stringify({ ...receipt, thread: "other" }), JSON.stringify({ kind: "ok", thread })])(
  "an uncertain lead receipt (%s) holds the original rather than replaying or typing it",
  async (stdout) => {
    const { w, d, lead } = setup();
    lead.app = "omo";
    await bindLead(d, session);
    const received: string[] = [];
    w.reviewer = (args) => {
      received.push(String(args.at(-1)));
      return { code: 0, stdout };
    };

    expect(await send(d, "lead", "private", "demo")).toBe("HELD");
    await dutyTick(d);
    expect(received.filter((s) => s.includes("private"))).toEqual(["private"]);
    expect(lead.received).toEqual([]);
    expect(d.store.queued(ref)[0]?.attempt).toMatchObject({ state: "ambiguous" });
  },
);

test("an hc lead with a temporarily unreachable thread keeps its message without pasting", async () => {
  const { w, d } = setup();
  w.hc.terminals.set("t1", terminal());
  d.store.setRole("lead", { runtime: "hc", id: "t1" });
  await bindLead(d, { ...session, HC_TERMINAL_ID: "t1" });
  w.reviewer = () => ({ code: 1, stdout: JSON.stringify({ kind: "error", error: { code: "not_found" } }) });
  expect(await send(d, "lead", "--literal", "demo")).toBe("QUEUED");
  w.reviewer = () => ({ code: 0, stdout: JSON.stringify(receipt) });

  expect(await dutyTick(d)).toContainEqual({ pane: "hc:t1", action: "flushed" });
  expect(w.hc.sent).toEqual([]);
});

test("a batch over the thread byte limit drains in order without truncating a multibyte message", async () => {
  const { w, d, lead } = setup();
  lead.app = "omo";
  await bindLead(d, session);
  const first = "한".repeat(10922);
  for (const text of [first, "next"]) d.store.enqueue(ref, { text, from: "demo", at: w.clock });
  const received: string[] = [];
  w.reviewer = (args) => {
    const message = String(args.at(-1));
    if (Buffer.byteLength(message) > 32768) return { code: 1, stdout: "" };
    received.push(message);
    return { code: 0, stdout: JSON.stringify(receipt) };
  };

  await dutyTick(d);
  await dutyTick(d);

  expect(received).toEqual([first, "next"]);
  expect(d.store.queued(ref)).toEqual([]);
});

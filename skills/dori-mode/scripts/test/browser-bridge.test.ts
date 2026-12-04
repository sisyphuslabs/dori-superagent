import { expect, test } from "bun:test";
import { fromHand, makeBridge } from "../src/browser-bridge.ts";

const EXT = { "x-dori-hand": "HAND" };
const req = (path: string, init: RequestInit & { headers?: Record<string, string> } = {}) =>
  new Request(`http://127.0.0.1:47613${path}`, init);

test("only the extension (it holds the hand token) may poll or answer; a page or a bare request is refused", () => {
  expect(fromHand(req("/poll", { headers: EXT }), "HAND")).toBe(true);
  expect(fromHand(req("/poll", { headers: { origin: "safari-web-extension://ABC" } }), "HAND")).toBe(false);
  expect(fromHand(req("/poll"), "HAND")).toBe(false);
});

test("a command waits for the hand's poll, and the hand's result wakes the command", async () => {
  const b = makeBridge("TOKEN", "HAND");
  const cmd = b.fetch(
    req("/cmd", { method: "POST", headers: { "x-dori-token": "TOKEN" }, body: JSON.stringify({ op: "snapshot" }) }),
  );
  const polled = (await (await b.fetch(req("/poll", { headers: EXT }))).json()) as { id: string; op: string };
  expect(polled.op).toBe("snapshot");
  await b.fetch(
    req("/result", {
      method: "POST",
      headers: EXT,
      body: JSON.stringify({ id: polled.id, ok: true, data: { title: "t" } }),
    }),
  );
  expect(await (await cmd).json()).toEqual({ ok: true, data: { title: "t" } });
});

test("a wrong token cannot send a command, and a page cannot take one", async () => {
  const b = makeBridge("TOKEN", "HAND");
  expect((await b.fetch(req("/cmd", { method: "POST", headers: { "x-dori-token": "nope" }, body: "{}" }))).status).toBe(
    403,
  );
  expect((await b.fetch(req("/poll", { headers: { origin: "https://evil.example" } }))).status).toBe(403);
});

test("when a newer copy of the extension appears, the older one stops and what it held goes to the newer", async () => {
  const b = makeBridge("TOKEN", "HAND");
  const copy = (started: number) => ({ ...EXT, "x-dori-hand-started": String(started) });
  const send = (op: string) =>
    b.fetch(req("/cmd", { method: "POST", headers: { "x-dori-token": "TOKEN" }, body: JSON.stringify({ op }) }));
  const held = send("tabs");
  const old = (await (await b.fetch(req("/poll", { headers: copy(100) }))).json()) as { id: string; op: string };
  expect(old.op).toBe("tabs");
  const oldPoll = b.fetch(req("/poll", { headers: copy(100) }));
  const taken = (await (await b.fetch(req("/poll", { headers: copy(200) }))).json()) as { id: string; op: string };
  expect(taken).toEqual(old);
  expect((await oldPoll).status).toBe(410);
  expect((await b.fetch(req("/poll", { headers: copy(100) }))).status).toBe(410);
  const body = JSON.stringify({ id: taken.id, ok: true, data: [] });
  await b.fetch(req("/result", { method: "POST", headers: copy(200), body }));
  expect(await (await held).json()).toEqual({ ok: true, data: [] });
});

test("a slow command is never handed out a second time, and a result from an older copy still counts", async () => {
  const b = makeBridge("TOKEN", "HAND");
  const copy = { ...EXT, "x-dori-hand-started": "100" };
  const send = (op: string) =>
    b.fetch(req("/cmd", { method: "POST", headers: { "x-dori-token": "TOKEN" }, body: JSON.stringify({ op }) }));
  const click = send("click");
  const first = (await (await b.fetch(req("/poll", { headers: copy }))).json()) as { id: string; op: string };
  const second = b.fetch(req("/poll", { headers: copy }));
  const tabs = send("tabs");
  const next = (await (await second).json()) as { id: string; op: string };
  expect(first.op).toBe("click");
  expect(next.op).toBe("tabs");
  for (const id of [first.id, next.id])
    await b.fetch(req("/result", { method: "POST", headers: EXT, body: JSON.stringify({ id, ok: true }) }));
  expect(await (await click).json()).toEqual({ ok: true });
  expect(await (await tabs).json()).toEqual({ ok: true });
});

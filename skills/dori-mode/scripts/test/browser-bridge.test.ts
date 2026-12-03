import { expect, test } from "bun:test";
import { fromExtension, makeBridge } from "../src/browser-bridge.ts";

const EXT = { origin: "safari-web-extension://ABC-123" };
const req = (path: string, init: RequestInit & { headers?: Record<string, string> } = {}) =>
  new Request(`http://127.0.0.1:47613${path}`, init);

test("only the Safari extension may poll or answer; a web page's origin is refused", () => {
  expect(fromExtension(req("/poll", { headers: EXT }))).toBe(true);
  expect(fromExtension(req("/poll", { headers: { origin: "https://evil.example" } }))).toBe(false);
  expect(fromExtension(req("/poll"))).toBe(false);
});

test("a command waits for the hand's poll, and the hand's result wakes the command", async () => {
  const b = makeBridge("TOKEN");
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
  const b = makeBridge("TOKEN");
  expect((await b.fetch(req("/cmd", { method: "POST", headers: { "x-dori-token": "nope" }, body: "{}" }))).status).toBe(
    403,
  );
  expect((await b.fetch(req("/poll", { headers: { origin: "https://evil.example" } }))).status).toBe(403);
});

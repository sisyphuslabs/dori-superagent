/** Preload for spawned `approve iphone` runs: Telegram answers locally and every call is appended to FAKE_TG_LOG. */
import { appendFileSync } from "node:fs";

const log = process.env["FAKE_TG_LOG"] ?? "";
let n = 100;
const real = globalThis.fetch;
globalThis.fetch = (async (input: Request | string | URL, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  if (!url.startsWith("https://api.telegram.org")) return real(input, init);
  const method = url.split("/").pop() ?? "";
  if (log) appendFileSync(log, `${method} ${typeof init?.body === "string" ? init.body : ""}\n`);
  const result = method === "sendMessage" || method === "sendPhoto" ? { message_id: ++n } : true;
  return new Response(JSON.stringify({ ok: true, result }), { headers: { "content-type": "application/json" } });
}) as typeof fetch;

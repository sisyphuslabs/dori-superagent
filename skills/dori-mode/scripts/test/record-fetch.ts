import { appendFileSync } from "node:fs";

// Preloaded into a CLI process by send-cli.test.ts and slack-owner-wiring.test.ts: every request is appended to
// $DORI_TEST_FETCH_LOG and answered with a successful reply for its API, so no request leaves the machine.
const log = process.env["DORI_TEST_FETCH_LOG"] ?? "";
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  appendFileSync(
    log,
    `${JSON.stringify({ url, body: typeof init?.body === "string" ? JSON.parse(init.body) : null })}\n`,
  );
  if (url.includes("slack.com/api/")) {
    const method = url.split("/").pop() ?? "";
    const body = method === "auth.test" ? { ok: true, user_id: "U_BOT" } : { ok: true, threads: [], messages: [] };
    return new Response(JSON.stringify(body), { status: 200 });
  }
  return new Response(JSON.stringify({ ok: true, result: { message_id: 99 } }), { status: 200 });
}) as typeof fetch;

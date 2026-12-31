import { expect, test } from "bun:test";
import { Discord } from "../src/messenger/discord.ts";
import {
  fetchHttp,
  type Http,
  type HttpRequest,
  type HttpResponse,
  MessengerError,
  timeoutOf,
  UnsafeMessageError,
  withBackoff,
} from "../src/messenger/http.ts";
import { Slack } from "../src/messenger/slack.ts";
import { htmlTable, startThinking, Telegram, THINKING } from "../src/messenger/telegram.ts";
import { fakeClock } from "./fakes.ts";

type Script = (req: HttpRequest, n: number) => HttpResponse;

const fakeHttp = (script: Script) => {
  const seen: HttpRequest[] = [];
  const http: Http = async (req) => {
    seen.push(req);
    return script(req, seen.length);
  };
  return { http, seen };
};

const ok = (body: unknown, status = 200, headers: Record<string, string> = {}): HttpResponse => ({
  status,
  headers,
  body: JSON.stringify(body),
});

const sleeps = () => {
  const waited: number[] = [];
  const clock = {
    ...fakeClock(0),
    sleep: async (ms: number) => {
      waited.push(ms);
    },
  };
  return { clock, waited };
};

test("a Slack post that hits the rate limit waits retry-after seconds, retries, and lands in the thread", async () => {
  const { http, seen } = fakeHttp((_, n) =>
    n === 1
      ? ok({ ok: false, error: "ratelimited" }, 429, { "retry-after": "3" })
      : ok({ ok: true, channel: "C1", ts: "111.222" }),
  );
  const { clock, waited } = sleeps();
  const posted = await new Slack(http, clock, { token: "t" }).post("C1", "deploy finished", "100.1");
  expect(posted).toEqual({ channel: "C1", ts: "111.222" });
  expect(waited).toEqual([3000]);
  expect(JSON.parse(String(seen[1]?.body))).toEqual({ channel: "C1", text: "deploy finished", thread_ts: "100.1" });
});

test("a Slack error that is not transient fails at once with the API error, without retries", async () => {
  const { http, seen } = fakeHttp(() => ok({ ok: false, error: "channel_not_found" }));
  const err = await new Slack(http, sleeps().clock, { token: "t" }).edit("C9", "1.2", "x").catch((e: unknown) => e);
  expect(err).toBeInstanceOf(MessengerError);
  expect((err as MessengerError).code).toBe("channel_not_found");
  expect(seen).toHaveLength(1);
});

test("text carrying a $( substitution is refused before any request goes out, on every platform", async () => {
  const { http, seen } = fakeHttp(() => ok({ ok: true }));
  const clock = sleeps().clock;
  await expect(new Slack(http, clock, { token: "t" }).post("C1", "result: $(whoami)")).rejects.toBeInstanceOf(
    UnsafeMessageError,
  );
  await expect(new Telegram(http, clock, "b").send({ chatId: 1 }, "$(id)")).rejects.toBeInstanceOf(UnsafeMessageError);
  await expect(new Discord(http, clock, "b").send("9", "x $(ls)")).rejects.toBeInstanceOf(UnsafeMessageError);
  expect(seen).toHaveLength(0);
});

test("a Slack upload asks for an upload URL, sends the bytes there, then shares the file into the thread", async () => {
  const { http, seen } = fakeHttp((req) => {
    if (req.url.endsWith("files.getUploadURLExternal"))
      return ok({ ok: true, upload_url: "https://files.example/up/1", file_id: "F1" });
    if (req.url.startsWith("https://files.example")) return { status: 200, headers: {}, body: "OK" };
    return ok({ ok: true });
  });
  const id = await new Slack(http, sleeps().clock, { token: "t" }).upload(
    "C1",
    "report.png",
    new Uint8Array([1, 2, 3]),
    "5.6",
  );
  expect(id).toBe("F1");
  expect(seen.map((r) => r.url.split("/").pop())).toEqual([
    "files.getUploadURLExternal",
    "1",
    "files.completeUploadExternal",
  ]);
  expect(JSON.parse(String(seen[2]?.body))).toMatchObject({ channel_id: "C1", thread_ts: "5.6" });
});

test("a Telegram reply starts as Thinking…, streams drafts no faster than the interval, then persists as a real message", async () => {
  const { http, seen } = fakeHttp((req) =>
    ok({ ok: true, result: req.url.endsWith("sendMessage") ? { message_id: 77 } : true }),
  );
  const clock = fakeClock(10_000);
  const tg = new Telegram(http, clock, "b");
  const s = await startThinking(tg, clock, { chatId: 5, threadId: 9 });
  clock.at += 100;
  await s.push("Half");
  clock.at += 900;
  await s.push("Half done");
  const id = await s.finish("All done");
  const calls = seen.map((r) => [r.url.split("/").pop(), JSON.parse(String(r.body)).text]);
  expect(calls).toEqual([
    ["sendMessageDraft", THINKING],
    ["sendMessageDraft", "Half done"],
    ["sendMessage", "All done"],
  ]);
  expect(id).toBe(77);
  expect(JSON.parse(String(seen[0]?.body)).message_thread_id).toBe(9);
});

test("Telegram's retry_after in the error body is honored", async () => {
  const { http } = fakeHttp((_, n) =>
    n === 1
      ? ok({ ok: false, error_code: 429, parameters: { retry_after: 7 } }, 429)
      : ok({ ok: true, result: { message_id: 1 } }),
  );
  const { clock, waited } = sleeps();
  await new Telegram(http, clock, "b").send({ chatId: 1 }, "hi");
  expect(waited).toEqual([7000]);
});

test("a rich Telegram table escapes HTML and lines columns up inside one pre block", () => {
  expect(
    htmlTable(
      ["name", "n"],
      [
        ["a<b", "10"],
        ["c", "2"],
      ],
    ),
  ).toBe("<pre>name  n \n----  --\na&lt;b   10\nc     2 </pre>");
});

test("Discord messages are sent without pinging anyone and edited in place; threads are named and archived", async () => {
  const { http, seen } = fakeHttp((req) =>
    ok(req.method === "POST" && req.url.endsWith("/messages") ? { id: "M1" } : { id: "T1" }),
  );
  const dc = new Discord(http, sleeps().clock, "b");
  expect(await dc.send("C1", "hello @everyone")).toBe("M1");
  await dc.edit("C1", "M1", "hello again");
  expect(await dc.startThread("C1", "M1", "[working] fix login")).toBe("T1");
  await dc.setThread("T1", { name: "[done] fix login", archived: true });
  expect(JSON.parse(String(seen[0]?.body)).allowed_mentions).toEqual({ parse: [] });
  expect(seen.map((r) => `${r.method} ${r.url.replace("https://discord.com/api/v10", "")}`)).toEqual([
    "POST /channels/C1/messages",
    "PATCH /channels/C1/messages/M1",
    "POST /channels/C1/messages/M1/threads",
    "PATCH /channels/T1",
  ]);
});

for (const platform of ["discord", "slack", "telegram"] as const) {
  test(platform + " never repeats a message after a server error, even after rate limiting", async () => {
    const { http, seen } = fakeHttp((_, n) => {
      if (n === 1) return ok({}, 429, { "retry-after": "1" });
      if (n === 2) return ok({ ok: false }, 503);
      return ok({ ok: true, id: "123", channel: "C1", ts: "123.4", result: { message_id: 42 } });
    });
    const { clock, waited } = sleeps();
    const post = () => {
      switch (platform) {
        case "slack":
          return new Slack(http, clock, { token: "fixture" }).post("C1", "once");
        case "discord":
          return new Discord(http, clock, "fixture").send("C1", "once");
        case "telegram":
          return new Telegram(http, clock, "fixture").send({ chatId: 1 }, "once");
      }
    };
    await expect(post()).rejects.toThrow(/HTTP 503: outcome uncertain/);
    expect(seen).toHaveLength(2);
    expect(waited).toEqual([1000]);
  });
}

test("Telegram rejects an HTTP error even if an intermediary returns a success-shaped body", async () => {
  const { http, seen } = fakeHttp(() => ok({ ok: true, result: { message_id: 42 } }, 502));
  await expect(new Telegram(http, sleeps().clock, "fixture").send({ chatId: 1 }, "once")).rejects.toBeInstanceOf(
    MessengerError,
  );
  expect(seen).toHaveLength(1);
});

test("GET and read-only RPCs carried by POST still back off and retry", async () => {
  const { http, seen } = fakeHttp((_, n) => (n % 2 === 1 ? ok({}, 503) : ok({ ok: true, result: [] })));
  const { clock, waited } = sleeps();
  await new Discord(http, clock, "fixture").call("GET", "/users/@me");
  await new Telegram(http, clock, "fixture").call("getUpdates", {});
  await new Slack(http, clock, { token: "fixture" }).call("conversations.replies", {});
  expect(seen).toHaveLength(6);
  expect(waited).toEqual([1000, 1000, 1000]);
});

test("a post to a server that never answers, or stops halfway, ends as uncertain at its time limit", async () => {
  using silent = Bun.serve({
    port: 0,
    idleTimeout: 0,
    fetch: (req) =>
      req.url.endsWith("/half")
        ? new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode('{"ok":')) }))
        : new Promise<Response>(() => {}),
  });
  for (const path of ["", "half"]) {
    const post = { method: "POST", url: silent.url.href + path, body: "{}", timeoutMs: 50 } as const;
    await expect(withBackoff(fetchHttp, sleeps().clock, post)).rejects.toThrow(/^no answer within .*uncertain/);
  }
});

test("a post that gets no answer in time is uncertain and is not sent again; a read says what happened", async () => {
  const { http, seen } = fakeHttp(() => {
    throw new DOMException("The operation timed out.", "TimeoutError");
  });
  const slack = new Slack(http, sleeps().clock, { token: "fixture" });
  await expect(slack.post("C1", "once")).rejects.toThrow(/outcome uncertain/);
  expect(seen).toHaveLength(1);
  await expect(slack.call("conversations.replies", {})).rejects.toThrow(/^no answer within 15 s$/);
});

test("a long poll and a file get more time than a plain call", async () => {
  const { http, seen } = fakeHttp(() => ok({ ok: true, result: [] }));
  await new Telegram(http, sleeps().clock, "fixture").call("getUpdates", { timeout: 25 });
  const [poll] = seen.map(timeoutOf);
  const plain = timeoutOf({ method: "POST", url: "", body: "{}" });
  expect(poll).toBeGreaterThan(25_000 + 5_000);
  expect(timeoutOf({ method: "POST", url: "", body: new Uint8Array(1) })).toBeGreaterThan(60_000);
  expect(plain).toBeLessThan(30_000);
});

import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { askOmoProvider, askRef, askWithBackup, refsToAsk } from "../src/omo-provider.ts";

/** A home with one OmO provider "p", so the ask reaches the stubbed fetch instead of a real endpoint. */
const home = (): string => {
  const h = mkdtempSync(join(tmpdir(), "omo-provider-"));
  mkdirSync(join(h, ".omo", "agent"), { recursive: true });
  writeFileSync(
    join(h, ".omo", "agent", "models.json"),
    JSON.stringify({ providers: { p: { baseUrl: "https://p.test/v1" } } }),
  );
  writeFileSync(join(h, ".omo", "agent", "auth.json"), JSON.stringify({ p: { key: "k" } }));
  return h;
};

/** A home with two providers, "p" and "q", each with a key, so a test can refuse one and answer from the other. */
const twoProviders = (): string => {
  const h = mkdtempSync(join(tmpdir(), "omo-provider-"));
  mkdirSync(join(h, ".omo", "agent"), { recursive: true });
  const providers = { p: { baseUrl: "https://p.test/v1" }, q: { baseUrl: "https://q.test/v1" } };
  writeFileSync(join(h, ".omo", "agent", "models.json"), JSON.stringify({ providers }));
  writeFileSync(join(h, ".omo", "agent", "auth.json"), JSON.stringify({ p: { key: "k" }, q: { key: "k" } }));
  return h;
};

/** Answer every request with this response, and give back the undo. */
const answering = (status: number, body: unknown): (() => void) => {
  const real = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
  return () => {
    globalThis.fetch = real;
  };
};

test("a reasoning model that fills the whole budget is named as that, not as an empty answer", async () => {
  const restore = answering(200, { choices: [{ message: { content: "" }, finish_reason: "length" }] });
  try {
    expect(await askOmoProvider("p", "m", "q", 1_000, 800, home())).toEqual({
      error: "p spent all 800 tokens thinking and answered with nothing",
    });
  } finally {
    restore();
  }
});

test("a refused ask keeps the provider's own message, and askRef hands it to the caller", async () => {
  const restore = answering(429, { status_code: 429, message: "Too Many Requests" });
  try {
    expect(await askRef("p/m", "q", 1_000, 100, home())).toEqual({ error: "p answered 429: Too Many Requests" });
  } finally {
    restore();
  }
});

test("the ref then its config backups, without repeats or refs no provider can serve", () => {
  const h = twoProviders();
  expect(refsToAsk("p/m1", ["p/m1", "q/backup", "nokey/m", "nokey/m"], h)).toEqual(["p/m1", "q/backup"]);
  expect(refsToAsk("p/m1", [], h)).toEqual(["p/m1"]);
});

test("a slot that hits one provider's 502 is answered by the config backup instead of losing its work", async () => {
  const h = twoProviders();
  const asked: string[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    const { model } = JSON.parse(String(init.body)) as { model: string };
    asked.push(`${String(url)} ${model}`);
    return url.startsWith("https://p.test")
      ? new Response(JSON.stringify({ error: { message: "Internal error" } }), { status: 502 })
      : new Response(JSON.stringify({ choices: [{ message: { content: "ok from q" } }] }), { status: 200 });
  }) as unknown as typeof fetch;
  try {
    expect(await askWithBackup(refsToAsk("p/m1", ["q/backup"], h), "q", 1_000, 100, h)).toEqual({ text: "ok from q" });
    expect(asked).toEqual(["https://p.test/v1/chat/completions m1", "https://q.test/v1/chat/completions backup"]);
  } finally {
    globalThis.fetch = real;
  }
});

test("when every model refuses the first reason is kept; an empty answer moves on to the next model", async () => {
  const restore = answering(503, { message: "down" });
  try {
    expect(await askWithBackup(["p/m1", "q/m1"], "q", 1_000, 100, home())).toEqual({ error: "p answered 503: down" });
  } finally {
    restore();
  }
  const h = twoProviders();
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: string) =>
    url.startsWith("https://p.test")
      ? new Response(JSON.stringify({ choices: [{ message: { content: "" }, finish_reason: "length" }] }))
      : new Response(JSON.stringify({ choices: [{ message: { content: "두 번째" } }] }))) as unknown as typeof fetch;
  try {
    expect(await askWithBackup(["p/m1", "q/m1"], "q", 1_000, 100, h)).toEqual({ text: "두 번째" });
  } finally {
    globalThis.fetch = real;
  }
});

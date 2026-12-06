/** The Discord scenario against fakes: the webhook, its kept credential, the bot budget and what counts as an answer. */
import { expect, test } from "bun:test";

import { question } from "../src/live-eval.ts";
import { discordRoom } from "../src/live-eval-discord.ts";
import { fakeDeps, reply, SETTINGS } from "./live-eval-fakes.ts";

test("Discord without Manage Webhooks is skipped, not failed, and says what the owner can do", async () => {
  const { deps } = fakeDeps((url) => (url.endsWith("/webhooks") ? reply({ message: "Missing Permissions" }, 403) : {}));
  const r = await discordRoom(deps, SETTINGS);
  expect(r.status).toBe("skip");
  expect(r.detail).toContain("웹후크 관리");
});

test("Discord: the room is asked through the webhook, and Dori's answer in that room passes", async () => {
  let polls = 0;
  let asked = { text: "", answer: "" };
  const f = fakeDeps((url, init) => {
    if (url.endsWith("/channels/C1/webhooks")) return { id: "W", token: "T" };
    if (url.endsWith("/users/@me")) return { id: "DORI" };
    if (url.includes("/webhooks/W/T")) return { id: "100" };
    if (url.includes("/messages?after=100")) {
      polls++;
      return polls < 2 ? [] : [{ id: "101", content: asked.answer, author: { id: "DORI" } }];
    }
    throw new Error(`unexpected ${url} ${init?.method}`);
  });
  // The clock moves only when the scenario sleeps, so the question it asks is the one asked here.
  asked = question(f.deps);
  const r = await discordRoom(f.deps, SETTINGS);
  expect(r.status).toBe("pass");
  expect(f.calls.find((c) => c.url.includes("/webhooks/W/T"))?.body).toContain(asked.text);
  // The webhook is made once and kept, so the next run does not make another.
  expect(JSON.parse(f.files.get("eval-discord-webhook.json") ?? "{}")).toEqual({ id: "W", token: "T", channel: "C1" });
});

test("Discord: a kept webhook that was deleted is made again once, and a broken cache file is ignored", async () => {
  let made = 0;
  let asked = { text: "", answer: "" };
  const f = fakeDeps((url) => {
    if (url.endsWith("/channels/C1/webhooks")) return { id: `W${++made}`, token: "T" };
    if (url.endsWith("/users/@me")) return { id: "DORI" };
    if (url.includes("/webhooks/OLD/T")) return reply({ message: "Unknown Webhook" }, 404);
    if (url.includes("/webhooks/W1/T")) return { id: "100" };
    if (url.includes("/messages?after=100")) return [{ id: "101", content: asked.answer, author: { id: "DORI" } }];
    throw new Error(url);
  });
  f.files.set("eval-discord-webhook.json", JSON.stringify({ id: "OLD", token: "T", channel: "C1" }));
  asked = question(f.deps);
  expect((await discordRoom(f.deps, SETTINGS)).status).toBe("pass");
  expect(made).toBe(1);
  f.files.set("eval-discord-webhook.json", "{not json");
  made = 0;
  expect((await discordRoom(f.deps, SETTINGS)).status).toBe("pass");
  expect(made).toBe(1);
});

test("Discord: the eval webhook's bot budget is cleared before each question", async () => {
  const forgot: string[] = [];
  const f = fakeDeps(
    (url) => {
      if (url.endsWith("/channels/C1/webhooks")) return { id: "W", token: "T" };
      if (url.endsWith("/users/@me")) return { id: "DORI" };
      if (url.includes("/webhooks/W/T")) return { id: "100" };
      return [];
    },
    { forgetBotBudget: (c, a) => void forgot.push(`${c}/${a}`) },
  );
  await discordRoom(f.deps, SETTINGS);
  expect(forgot).toEqual(["C1/도리 회귀 시험"]);
});

test("Discord: a channel that does not exist is skipped, and a webhook kept for another channel is not used", async () => {
  const gone = fakeDeps((url) => (url.endsWith("/webhooks") ? reply({ message: "Unknown Channel" }, 404) : {}));
  expect((await discordRoom(gone.deps, SETTINGS)).detail).toContain("찾을 수 없어요");
  let made = 0;
  const moved = fakeDeps((url) => {
    if (url.endsWith("/channels/C1/webhooks")) return { id: `N${++made}`, token: "T" };
    if (url.endsWith("/users/@me")) return { id: "DORI" };
    if (url.includes("/webhooks/N1/T")) return { id: "100" };
    return [];
  });
  moved.files.set("eval-discord-webhook.json", JSON.stringify({ id: "OLD", token: "T", channel: "C0" }));
  await discordRoom(moved.deps, { ...SETTINGS, answerMs: 0 });
  expect(made).toBe(1);
});

test("Discord: Dori posting something other than the number is a fail, and so is silence", async () => {
  const room = (posts: { content: string }[]) =>
    fakeDeps((url) => {
      if (url.endsWith("/channels/C1/webhooks")) return { id: "W", token: "T" };
      if (url.endsWith("/users/@me")) return { id: "DORI" };
      if (url.includes("/webhooks/W/T")) return { id: "100" };
      return posts.map((p, i) => ({ id: `${101 + i}`, content: p.content, author: { id: "DORI" } }));
    }).deps;
  expect((await discordRoom(room([{ content: "본문 확인하고 바로 답할게" }]), SETTINGS)).status).toBe("fail");
  expect((await discordRoom(room([]), SETTINGS)).status).toBe("fail");
});

test("Discord: the token comes from the environment first, like the service", async () => {
  const asked: string[] = [];
  const { deps } = fakeDeps((url) => (url.endsWith("/webhooks") ? reply({}, 403) : {}), {
    secret: async (n) => {
      asked.push(n);
      return n === "env:DORI_DISCORD_TOKEN" ? "tok" : undefined;
    },
  });
  await discordRoom(deps, SETTINGS);
  expect(asked[0]).toBe("env:DORI_DISCORD_TOKEN");
});

test("Discord: a bot token Discord refuses is a skip", async () => {
  const { deps } = fakeDeps((url) => (url.endsWith("/users/@me") ? reply({}, 401) : { id: "W", token: "T" }));
  expect((await discordRoom(deps, SETTINGS)).detail).toContain("토큰이 거부");
});

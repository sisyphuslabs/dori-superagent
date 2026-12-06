/** The 디코도리 live scenario: a webhook asks Dori a sum in the room, and Dori's own answer there is checked. */
import { type EvalDeps, type EvalSettings, json, question, type Scenario, saysNumber, waitFor } from "./live-eval.ts";

type DiscordMessage = { readonly id: string; readonly content: string; readonly author: { readonly id: string } };

const DISCORD = "https://discord.com/api/v10";
const WEBHOOK_STATE = "eval-discord-webhook.json";
const WEBHOOK_NAME = "도리 회귀 시험";

/**
 * The room is asked by a webhook, not a person: Dori answers a bot post that calls it by name, so the question goes
 * through the same inbound socket and lane as a person's. Without Manage Webhooks the scenario cannot run: `skip`.
 */
const discordHook = async (
  deps: EvalDeps,
  s: EvalSettings,
  auth: string,
): Promise<{ id: string; token: string } | string> => {
  const saved = cachedHook(deps, s.discordChannel);
  if (saved) return saved;
  const r = await deps.fetch(`${DISCORD}/channels/${s.discordChannel}/webhooks`, {
    method: "POST",
    headers: { authorization: auth, "content-type": "application/json" },
    body: JSON.stringify({ name: WEBHOOK_NAME }),
  });
  if (r.status === 403) return "디코 봇에 '웹후크 관리' 권한이 없어요 (지브가 서버 설정에서 한 번 켜 주면 돌아요)";
  if (r.status === 404) return `디코 채널 ${s.discordChannel} 을 찾을 수 없어요 (liveEval.discordChannel 확인)`;
  const h = await json<{ id: string; token: string }>(r);
  deps.state.write(WEBHOOK_STATE, JSON.stringify({ id: h.id, token: h.token, channel: s.discordChannel }));
  return h;
};

/** The kept webhook, or undefined when there is none or the file is not one (then a new one is made). */
const cachedHook = (deps: EvalDeps, channel: string): { id: string; token: string } | undefined => {
  try {
    const h = JSON.parse(deps.state.read(WEBHOOK_STATE) ?? "") as { id?: unknown; token?: unknown; channel?: unknown };
    // A webhook made for another channel (the setting changed) would post where nobody is watched: make a new one.
    return typeof h.id === "string" && typeof h.token === "string" && h.channel === channel
      ? { id: h.id, token: h.token }
      : undefined;
  } catch {
    return undefined;
  }
};

/** Posts the question through the webhook; a kept webhook that was deleted or regenerated is dropped and made again once. */
const askThroughHook = async (
  deps: EvalDeps,
  s: EvalSettings,
  auth: string,
  body: string,
): Promise<{ id: string } | string> => {
  for (let attempt = 0; attempt < 2; attempt++) {
    const hook = await discordHook(deps, s, auth);
    if (typeof hook === "string") return hook;
    const r = await deps.fetch(`${DISCORD}/webhooks/${hook.id}/${hook.token}?wait=true`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
    if ([401, 403, 404].includes(r.status) && attempt === 0) {
      deps.state.write(WEBHOOK_STATE, "");
      continue;
    }
    return json<{ id: string }>(r);
  }
  return "디코 웹후크를 다시 만들어도 쓸 수 없어요(봇 토큰·권한 확인)";
};

export const discordRoom: Scenario = async (deps, s) => {
  // The same places the Discord service reads its token: the environment first, then the file.
  const token = (await deps.secret("env:DORI_DISCORD_TOKEN")) ?? (await deps.secret(s.discordTokenFile));
  if (!token) return { status: "skip", detail: "디코 봇 토큰이 없어요" };
  const auth = `Bot ${token}`;
  const meR = await deps.fetch(`${DISCORD}/users/@me`, { headers: { authorization: auth } });
  // A stale or revoked bot token is setup, not the deploy: could not run.
  if ([401, 403, 404].includes(meR.status))
    return { status: "skip", detail: `디코 봇 토큰이 거부됐어요(HTTP ${meR.status})` };
  const me = await json<{ id: string }>(meR);
  const q = question(deps);
  // Dori answers a bot at most a few times per channel (BOT_REPLY_BUDGET); the eval webhook is a bot, so its count is
  // cleared each run or every deploy after the sixth would wait out its budget and roll back.
  deps.forgetBotBudget(s.discordChannel, WEBHOOK_NAME);
  const posted = await askThroughHook(
    deps,
    s,
    auth,
    JSON.stringify({ content: `<@${me.id}> ${q.text}`, allowed_mentions: { users: [me.id] } }),
  );
  if (typeof posted === "string") return { status: "skip", detail: posted };
  let other: string | undefined;
  const watched = waitFor(deps, s.answerMs, s.pollMs, async () => {
    const ms = await json<DiscordMessage[]>(
      await deps.fetch(`${DISCORD}/channels/${s.discordChannel}/messages?after=${posted.id}&limit=50`, {
        headers: { authorization: auth },
      }),
    );
    const mine = ms.filter((m) => m.author.id === me.id);
    other ||= mine.find((m) => !saysNumber(m.content, q.answer))?.content;
    return mine.find((m) => saysNumber(m.content, q.answer));
  });
  // No read permission or a channel that is gone is setup, not the deploy: could not run.
  const hit = await watched.catch((e: unknown) => (e instanceof Error ? e : new Error(String(e))));
  if (hit instanceof Error) return { status: "skip", detail: `디코방을 읽을 수 없어요: ${hit.message.slice(0, 80)}` };
  if (hit) return { status: "pass", detail: `디코방에 답이 올라왔어요: "${hit.content.slice(0, 60)}"` };
  if (other)
    return { status: "fail", detail: `디코도리가 숫자(${q.answer}) 대신 다른 글을 올렸어요: "${other.slice(0, 60)}"` };
  return {
    status: "fail",
    detail: `디코방에 ${Math.round(s.answerMs / 60_000)}분 안에 답(${q.answer})이 안 올라왔어요`,
  };
};

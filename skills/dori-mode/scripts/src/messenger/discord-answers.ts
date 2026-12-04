/**
 * Answers on Discord: a message handed to the lead pane is answered there, and the answer is posted back to the
 * channel it came from as a reply to the message that asked. The waiting, the answer read and the post back are the
 * shared reply loop; what is Discord's own is the bot post that called Dori, and the talk the room had while the
 * gateway was down.
 *
 * The human's messages are answered by the lead pane. A bot post that called Dori is answered in the room by
 * `discord-bot-replies.ts`, with the lead's answer when it has one; other bot chatter is logged and left alone.
 */

import type { DoriConfig } from "../config.ts";
import { type ChosenRuntimes, run, runtimesOf } from "../run.ts";
import { lastAnswer, sessionSize } from "./answer-log.ts";
import type { RoomMessage } from "./channel.ts";
import { forPane } from "./channel.ts";
import { botAnswerer } from "./discord-bot-replies.ts";
import { discordChannel } from "./discord-channel.ts";
import type { Discord } from "./discord.ts";
import type { Inbound } from "./discord-gateway.ts";
import { handOff } from "./handoff.ts";
import { resolveLeadRef, sessionPathForPaneWhenReady } from "./pane.ts";
import { type ReplyLoop, startReplyLoop } from "./reply-loop.ts";
import { note, type Pending } from "./room-state.ts";

const POLL_MS = 1_500;
const MAX_WAIT_MS = 20 * 60 * 1000;

const clock = { now: () => Date.now(), sleep: (ms: number) => Bun.sleep(ms) };

const roomOf = (i: Inbound): RoomMessage => ({
  platform: "discord",
  room: i.channel,
  messageId: i.messageId,
  author: i.author,
  text: i.text,
  ...(i.mentions === undefined ? {} : { mentions: i.mentions }),
  ...(i.replyToAuthor === undefined ? {} : { replyToAuthor: i.replyToAuthor }),
});

/** How much of each missed message the lane is shown: enough to follow the talk, not a wall to answer. */
const MISSED_LINE = 200;

export const missedPrompt = (missed: readonly Inbound[]): string =>
  [
    `디코 수신 · 놓친 대화 (연결이 끊긴 동안 채널=${missed[0]?.channel ?? "?"}에 올라온 글 ${missed.length}개, 오래된 것부터)`,
    ...missed.map(
      (m) => `- ${forPane(m.author)}: ${forPane(m.text.replace(/\s+/g, " ").trim().slice(0, MISSED_LINE))}`,
    ),
    "이건 지난 대화라 답해도 디코로 올라가지 않습니다. 답하지 말고 흐름만 알아 두세요. 필요하면 지브가 다시 부릅니다.",
  ].join("\n");

export const startDiscordReplies = (
  discord: Discord,
  stateDir: string,
  config: DoriConfig,
  sessionPath: () => Promise<string | undefined> = () => sessionPathForPaneWhenReady(config),
  rts: ChosenRuntimes = runtimesOf({ run, clock, config }),
  pollMs = POLL_MS,
): Omit<ReplyLoop, "enqueue"> & {
  readonly enqueue: (item: Omit<Pending, "offset">) => Promise<boolean>;
  readonly enqueueBot: (inbound: Inbound) => Promise<boolean>;
  /** A person's message, with the pane's own session log looked up here so a miss is logged, not dropped without a word. */
  readonly enqueueResolved: (inbound: Inbound) => Promise<boolean>;
  /** The talk the room had while the gateway was down: shown to the lane once, never answered (no pending entry). */
  readonly remember: (missed: readonly Inbound[]) => Promise<boolean>;
} => {
  const channel = discordChannel(discord);
  const loop = startReplyLoop({ channel, stateName: "discord", stateDir, config, rts, pollMs });
  let stopped = false;

  /** The lead's answer to a bot that called Dori: handed over like a human's message, then read from its log. */
  const askLead = async (inbound: Inbound): Promise<string | undefined> => {
    const ref = (await resolveLeadRef(config, rts).catch(() => undefined))?.ref;
    if (!ref) return undefined;
    const sessionLog = await sessionPath();
    if (!sessionLog) return undefined;
    const size = sessionSize(sessionLog);
    if (!(await handOff(rts, ref, channel.prompt(roomOf(inbound), sessionLog)))) return undefined;
    const started = Date.now();
    while (!stopped && Date.now() - started < MAX_WAIT_MS) {
      await Bun.sleep(pollMs);
      const text = lastAnswer(sessionLog, size);
      if (text) return text;
    }
    return undefined;
  };

  const answerBot = botAnswerer({
    discord,
    stateDir,
    selfId: config.discordSelfId ?? "",
    note: (line) => note(stateDir, line, "discord"),
    answer: async (inbound) => {
      const answered = await askLead(inbound);
      if (answered) return answered;
      const sessionLog = await sessionPath();
      return sessionLog ? lastAnswer(sessionLog, 0) : undefined;
    },
  });

  return {
    stop: () => {
      stopped = true;
      loop.stop();
    },
    enqueue: async (item) =>
      await loop.enqueue(
        {
          platform: "discord",
          room: item.channel,
          messageId: item.messageId,
          author: item.author ?? "",
          text: item.text ?? "",
          ...(item.mentions === undefined ? {} : { mentions: item.mentions }),
          ...(item.replyToAuthor === undefined ? {} : { replyToAuthor: item.replyToAuthor }),
        },
        item.sessionPath,
      ),
    enqueueResolved: async (inbound) => {
      const sessionLog = await sessionPathForPaneWhenReady(config);
      if (sessionLog) return await loop.enqueue(roomOf(inbound), sessionLog);
      note(stateDir, `no session log for the room's pane; ${inbound.messageId} not handed over`, "discord");
      return false;
    },
    enqueueBot: answerBot,
    remember: async (missed) => {
      const ref = (await resolveLeadRef(config, rts).catch(() => undefined))?.ref;
      const ok = ref !== undefined && (await handOff(rts, ref, missedPrompt(missed)));
      note(
        stateDir,
        `missed talk (${missed.length} message(s)) ${ok ? "shown to" : "not handed to"} the lane, unanswered`,
        "discord",
      );
      return ok;
    },
  };
};

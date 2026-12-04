/**
 * The room's lane: a Discord channel is answered in the lane that watches it (`leadPane` names the lane), and its
 * answer goes back to the room through `hooks.discordReply`. The lane runs `dori send` itself, or whatever the hook
 * names; without a hook the bridge posts the answer.
 *
 * The lane is told where to read the message (its session log, from the offset the message is logged at) so the answer
 * can be found without guessing which assistant text belongs to which message. The answer is read from that log, not
 * the screen, so a long answer arrives whole.
 *
 * The prompt is typed into a pane that is watching a room, so it is the room's own name for the message and nothing
 * more: a line that reads like a standing order ("답은 …만 쓰고") is taken as a command and repeated by a lane that
 * answers in prose, and the watchdog then sees one command run over and over.
 */
import type { DoriConfig } from "../config.ts";
import { fill } from "../config.ts";
import type { ChosenRuntimes, Clock, Runner } from "../run.ts";
import { run as realRun, runtimesOf } from "../run.ts";
import { statusLookup } from "../sessions.ts";
import type { Discord } from "./discord.ts";
import type { Inbound } from "./discord-gateway.ts";
import { postAnswer, roomWhere } from "./channel.ts";
import { laneAnswerer } from "./discord-lane-answer.ts";
import { discordChannel } from "./discord-channel.ts";
import { handOff } from "./handoff.ts";
import { lastAnswer, sessionSize } from "./answer-log.ts";
import { resolveLeadRef, sessionPathForPane } from "./pane.ts";
import { note } from "./room-state.ts";

export type LaneAnswer = { readonly stop: () => void; readonly enqueue: (inbound: Inbound) => Promise<boolean> };

const POLL_MS = 1_500;
const MAX_WAIT_MS = 20 * 60 * 1000;
const clock = { now: () => Date.now(), sleep: (ms: number) => Bun.sleep(ms) };

/** True when the lane's input box already holds unsent text: typing then would append to it, not send. */
const askLane = async (
  config: DoriConfig,
  rts: ChosenRuntimes,
  sessionPath: () => Promise<string | undefined>,
  inbound: Inbound,
  clock: Clock,
): Promise<string | undefined> => {
  const ref = (await resolveLeadRef(config, rts).catch(() => undefined))?.ref;
  if (!ref) return undefined;
  const sessionLog = await sessionPath();
  if (!sessionLog) return undefined;
  // The prompt is the message's name and nothing else: a line that reads like a standing order is repeated by a
  // lane that answers in prose, and the watchdog then sees one command run over and over.
  const prompt = `${roomWhere("디코 수신", { platform: "discord", room: inbound.channel, messageId: inbound.messageId, author: inbound.author, text: inbound.text }, "채널")} · 세션기록=${sessionLog}`;
  const size = sessionSize(sessionLog);
  if (!(await handOff(rts, ref, prompt))) return undefined;
  const started = clock.now();
  // The lane starts a turn for this message; the answer is read once that turn has ended, because a working lane may
  // still be writing it. A lane that never starts working (a refused prompt) is read on the next pass anyway.
  while (clock.now() - started < MAX_WAIT_MS) {
    await clock.sleep(POLL_MS);
    const now = (await statusLookup(rts, ref)).status;
    if (now === "working") continue;
    const text = lastAnswer(sessionLog, size);
    if (text) return text;
  }
  return undefined;
};

export const startLaneAnswers = (
  discord: Discord,
  config: DoriConfig,
  rts: ChosenRuntimes = runtimesOf({ run: realRun, clock, config }),
  run: Runner = realRun,
  sessionPath: () => Promise<string | undefined> = () => sessionPathForPane(config, rts),
  pollClock: Clock = clock,
): LaneAnswer => {
  const channel = discordChannel(discord);
  const answer = laneAnswerer({
    stateDir: config.stateDir,
    selfId: config.discordSelfId ?? "",
    answer: async (inbound) => await askLane(config, rts, sessionPath, inbound, pollClock),
    reply: async (inbound, text) => {
      const hook = config.hooks.discordReply;
      if (hook?.length) {
        const r = await run(fill(hook, { channel: inbound.channel, message: inbound.messageId, text }));
        if (r.code === 0) return true;
        note(config.stateDir, `lane reply hook failed for ${inbound.messageId}: ${r.err.slice(0, 160)}`, "discord");
      }
      await postAnswer(channel, { platform: "discord", room: inbound.channel, messageId: inbound.messageId }, text);
      return true;
    },
    note: (line) => note(config.stateDir, line, "discord"),
  });
  return { stop: () => {}, enqueue: answer };
};

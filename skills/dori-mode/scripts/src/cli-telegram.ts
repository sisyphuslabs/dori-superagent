/**
 * `dori inbound telegram`: the owner-gated poll, and what happens to a message it keeps. The poll moves its offset as
 * soon as an update is read (a throw holds it back for a replay), so the hand-over runs on its own: a slow pane lookup
 * must not stall the poll, and one that fails is noted in the room's log instead of losing the message silently.
 *
 * The message goes to the room's pane through the shared reply loop, so its answer lands back in this chat — in the
 * topic it came from — and nowhere else.
 */
import type { DoriConfig } from "./config.ts";
import { type Http, fetchHttp } from "./messenger/http.ts";
import { sessionPathForPaneWhenReady } from "./messenger/pane.ts";
import { startReplyLoop } from "./messenger/reply-loop.ts";
import { note, pendingPath, readPending } from "./messenger/room-state.ts";
import { Telegram } from "./messenger/telegram.ts";
import { telegramChannel } from "./messenger/telegram-channel.ts";
import { envInt, fileTgInboundStore, type TgInbound, telegramInboundLoop } from "./messenger/telegram-inbound.ts";
import { formatTelegramInbound } from "./messenger/telegram-line.ts";
import { adaptTelegram } from "./messenger/unified.ts";
import { routerOptionsFromEnv, routeTag } from "./router.ts";
import type { Clock, Runner } from "./run.ts";
import { runtimesOf } from "./run.ts";

export type TelegramInboundDeps = {
  readonly config: DoriConfig;
  readonly http?: Http;
  readonly clock: Clock;
  readonly run: Runner;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The pane's runtime; the real registry unless a test names its own (a fake pane, a fake log). */
  readonly rts?: ReturnType<typeof runtimesOf>;
  /** How often the reply loop looks again, and how long a one-shot pass waits for its answers to be posted. */
  readonly pollMs?: number;
  /** Reports a configuration problem the way the CLI does: one line, then exit. */
  readonly die: (message: string) => never;
};

const intOf = (env: TelegramInboundDeps["env"], name: string, die: TelegramInboundDeps["die"]): number => {
  try {
    return envInt(name, env[name]);
  } catch (e) {
    return die(e instanceof Error ? e.message : String(e));
  }
};

/** One message, held while its hand-over runs: the room's pane log is looked up, then the message is offered to it. */
const handOver = async (
  deps: TelegramInboundDeps,
  replies: ReturnType<typeof startReplyLoop>,
  i: TgInbound,
  rts: ReturnType<typeof runtimesOf>,
): Promise<void> => {
  const sessionLog = await sessionPathForPaneWhenReady(deps.config, rts);
  if (!sessionLog) {
    note(deps.config.stateDir, `no session log for the room's pane; ${i.updateId} not handed over`, "telegram");
    return;
  }
  await replies.enqueue(
    {
      platform: "telegram",
      room: String(i.chat),
      messageId: String(i.messageId ?? i.updateId),
      ...(i.thread === undefined ? {} : { thread: String(i.thread) }),
      author: i.username ?? String(i.from),
      text: i.text ?? "",
    },
    sessionLog,
  );
};

/** How long a one-shot pass waits for the answers it is owed before it returns without them. */
const DRAIN_MS = 20 * 60 * 1000;

/** Waits until the room has no message waiting for an answer, or the wait runs out. */
const drain = async (stateDir: string, pollMs: number): Promise<void> => {
  const started = Date.now();
  while (Date.now() - started < DRAIN_MS) {
    if (readPending(pendingPath(stateDir, "telegram")).length === 0) return;
    await Bun.sleep(pollMs);
  }
};

export const runTelegramInbound = async (deps: TelegramInboundDeps, minutes: number): Promise<void> => {
  const { config, clock, die: dieOf, env } = deps;
  const tg = new Telegram(
    deps.http ?? fetchHttp,
    clock,
    env["DORI_TELEGRAM_TOKEN"] ?? dieOf("DORI_TELEGRAM_TOKEN is not set"),
  );
  const store = fileTgInboundStore(`${config.stateDir}/telegram-offset`);
  const rts = deps.rts ?? runtimesOf({ run: deps.run, clock, config });
  const ownerId = intOf(env, "DORI_TELEGRAM_OWNER_ID", dieOf);
  const groupChatId =
    env["DORI_TELEGRAM_GROUP_ID"] === undefined ? undefined : intOf(env, "DORI_TELEGRAM_GROUP_ID", dieOf);
  const topicId = env["DORI_TELEGRAM_TOPIC_ID"] === undefined ? undefined : intOf(env, "DORI_TELEGRAM_TOPIC_ID", dieOf);
  const replies = startReplyLoop({
    channel: telegramChannel(tg),
    stateName: "telegram",
    stateDir: config.stateDir,
    config,
    rts,
    ...(deps.pollMs === undefined ? {} : { pollMs: deps.pollMs }),
  });
  console.log(`INBOUND_READY telegram owner=${ownerId} group=${groupChatId ?? "-"} topic=${topicId ?? "-"}`);
  // The poll's offset moves past an update as soon as it is read (a throw holds it back for a replay), so each
  // hand-over runs on its own; they are collected here so a pass that ends still waits for the messages it took.
  const handOvers: Promise<void>[] = [];
  await telegramInboundLoop(
    tg,
    store,
    {
      ownerId,
      ...(groupChatId !== undefined ? { groupChatId } : {}),
      ...(topicId !== undefined ? { topicId } : {}),
    },
    minutes,
    (i) => {
      console.log(formatTelegramInbound(i) + routeTag(adaptTelegram(i).message, routerOptionsFromEnv(env)));
      // An edit replaces a message already handed over: answering it again would post a second answer in the room.
      if (i.kind !== "message") return;
      handOvers.push(
        handOver(deps, replies, i, rts).catch((e) =>
          note(config.stateDir, `hand-over failed: ${String(e)}`, "telegram"),
        ),
      );
    },
    (m) => console.log(`WARN ${m}`.slice(0, 300)),
  );
  // One-shot (`minutes = 0`) still owes an answer to what it just handed over: the poll returns at once, so the
  // hand-overs are awaited, then the reply loop is left running until nothing is pending.
  await Promise.all(handOvers);
  await drain(config.stateDir, deps.pollMs ?? 500);
  replies.stop();
};

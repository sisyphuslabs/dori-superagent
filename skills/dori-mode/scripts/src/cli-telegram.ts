/**
 * `dori inbound telegram`: the owner-gated poll, and what happens to a message it keeps. Hand-overs run one at a time:
 * `handOff` types into a single pane and the pending list is read-modify-written, so two at once can lose a message
 * from that list or land in the pane's draft. Nothing is replayed — the offset moves past an update as soon as its
 * `INBOUND` line is out — so a failed hand-over is noted in the room's log, never retried.
 *
 * The message goes to the room's pane through the shared reply loop, so its answer lands back in this chat — in the
 * topic it came from — and nowhere else.
 */

import type { DoriConfig } from "./config.ts";
import { type Http, fetchHttp } from "./messenger/http.ts";
import { forPane } from "./messenger/channel.ts";
import { sessionPathForPaneWhenReady } from "./messenger/pane.ts";
import { keyOf, startReplyLoop } from "./messenger/reply-loop.ts";
import { note, pendingPath, pruneDeadPending, readPending, readPendingStrict } from "./messenger/room-state.ts";
import { Telegram } from "./messenger/telegram.ts";
import { telegramChannel } from "./messenger/telegram-channel.ts";
import { envInt, fileTgInboundStore, type TgInbound, telegramInboundLoop } from "./messenger/telegram-inbound.ts";
import { formatTelegramInbound } from "./messenger/telegram-line.ts";
import { adaptTelegram } from "./messenger/unified.ts";
import { routerOptionsFromEnv, routeTag } from "./router.ts";
import type { Clock, Runner } from "./run.ts";
import { runtimesOf } from "./run.ts";

/** How long a one-shot pass waits for the answers it is owed before it returns without them. */
const DRAIN_MS = 20 * 60 * 1000;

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

/** A media-only message's body, so the lane is told what arrived instead of being pointed at a log that never had it. */
const bodyOf = (i: TgInbound): string => i.text ?? (i.media === undefined ? "" : `[${i.media.kind} ${i.media.fileId}]`);

const handOver = async (
  deps: TelegramInboundDeps,
  replies: ReturnType<typeof startReplyLoop>,
  i: TgInbound,
  rts: ReturnType<typeof runtimesOf>,
): Promise<string | undefined> => {
  const sessionLog = await sessionPathForPaneWhenReady(deps.config, rts);
  if (!sessionLog) {
    note(deps.config.stateDir, `no session log for the room's pane; ${i.updateId} not handed over`, "telegram");
    return undefined;
  }
  const messageId = String(i.messageId ?? i.updateId);
  const taken = await replies.enqueue(
    {
      platform: "telegram",
      room: String(i.chat),
      messageId,
      ...(i.thread === undefined ? {} : { thread: String(i.thread) }),
      author: i.username ?? String(i.from),
      text: forPane(bodyOf(i)),
    },
    sessionLog,
  );
  if (!taken) {
    note(deps.config.stateDir, `the lane did not take ${messageId}; not handed over`, "telegram");
    return undefined;
  }
  return messageId;
};

/** Waits for the answers this pass is owed, by the message ids it enqueued, or until the wait runs out. */
const drain = async (clock: Clock, stateDir: string, pollMs: number, owed: ReadonlySet<string>): Promise<void> => {
  // The wait is taken from the injected clock so a test can drive the timeout instead of sleeping 20 minutes.
  const started = clock.now();
  const path = pendingPath(stateDir, "telegram");
  let unreadable = 0;
  while (clock.now() - started < DRAIN_MS) {
    const pending = readPendingStrict(path);
    // An unreadable file is not an empty one: the reply loop rewrites it after every batch, so a momentary read failure
    // would read as "nothing owed" and end a one-shot pass before the rest of this run's answers are posted.
    if (pending === undefined) {
      if (++unreadable > 3) return;
      await clock.sleep(pollMs);
      continue;
    }
    unreadable = 0;
    // Only this pass's messages: a stale pending file from a crashed run is not this run's to wait on.
    if (!pending.some((p) => owed.has(keyOf(p)))) return;
    await clock.sleep(pollMs);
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
  const oneShot = minutes <= 0;
  // A previous run's pending entry must never be answered by this one; the shared prune keeps the ones still answerable
  // and says why it dropped the rest. It runs before the reply loop, so no read sees the file in its pre-prune shape.
  pruneDeadPending(config.stateDir, "telegram");

  const replies = startReplyLoop({
    channel: telegramChannel(tg),
    stateName: "telegram",
    stateDir: config.stateDir,
    config,
    rts,
    ...(deps.pollMs === undefined ? {} : { pollMs: deps.pollMs }),
  });
  console.log(`INBOUND_READY telegram owner=${ownerId} group=${groupChatId ?? "-"} topic=${topicId ?? "-"}`);
  let chain: Promise<void> = Promise.resolve();
  const owed = new Set<string>();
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
      // An edit is printed and never handed over, even when the original is still waiting. Re-handing it over looks
      // helpful but is wrong twice: a message and its edit in one `getUpdates` response both arrive before any pending
      // entry exists (the hand-overs are chained after the batch), and a second hand-over replaces the pending entry's
      // offset so the first answer is skipped while the pane is asked twice. The owner sees the answer to the text he
      // sent before the edit; a correction worth a new answer is a new message.
      if (i.kind !== "message") return;
      chain = chain.then(async () => {
        // Two different events, deliberately told apart: `thrown` means the hand-over raised, `refused` means it ran and
        // said no (the pane held a draft, or there was no session log). Both leave the owner with silence — the offset has
        // already advanced, so the message never comes again — so each prints exactly one WARN naming its own cause.
        // They must not collapse into one `undefined`: a catch that returned undefined fell through to the refusal branch
        // and printed two lines for one exception, the second naming a cause that had not happened.
        //
        // The log file records the event once, in the same place whichever cause it was: `handOver` has already noted why
        // it said no, and a second `note` here named the same refusal as a new event in different words.
        const outcome: { readonly id?: string } | { readonly thrown: true } | { readonly refused: true } =
          await handOver(deps, replies, i, rts).then(
            (id) => (id === undefined ? { refused: true as const } : { id }),
            (e: unknown): { thrown: true } => {
              note(config.stateDir, `hand-over failed: ${String(e)}`, "telegram");
              console.log(`WARN telegram ${i.updateId} hand-over failed: ${String(e)}`.slice(0, 300));
              return { thrown: true };
            },
          );
        if ("refused" in outcome) {
          console.log(
            `WARN telegram ${i.updateId} was not handed over (pane busy or no session log); it will not be retried`.slice(
              0,
              300,
            ),
          );
        }
        // Only a one-shot pass drains, so only it needs the ids; a daemon would grow this set forever.
        // The room travels with the id: another chat's same-numbered message must never satisfy this. `messageId` is
        // what `keyOf` builds from, and the pending entry keeps the chat as a string, so both sides match.
        if ("id" in outcome && outcome.id !== undefined && oneShot)
          owed.add(keyOf({ channel: String(i.chat), messageId: outcome.id }));
      });
    },
    (m) => console.log(`WARN ${m}`.slice(0, 300)),
  );
  // One-shot (`minutes = 0`) still owes an answer to what it just handed over: the poll returns at once, so the chain
  // is awaited, then the reply loop is left running until this pass's messages are answered. A pending entry kept from a
  // previous run is owed too — its answer may still be on its way — so its id joins the set before the loop is stopped.
  await chain;
  for (const p of readPending(pendingPath(config.stateDir, "telegram"))) if (oneShot) owed.add(keyOf(p));
  await drain(clock, config.stateDir, deps.pollMs ?? 500, owed);
  replies.stop();
};

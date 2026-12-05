/**
 * `dori inbound telegram`: the owner-gated poll, and what happens to a message it keeps. Hand-overs run one at a time:
 * `handOff` types into a single pane and the pending list is read-modify-written, so two at once can lose a message
 * from that list or land in the pane's draft. Nothing is replayed — the offset moves past an update as soon as its
 * `INBOUND` line is out — so a failed hand-over is noted in the room's log, never retried.
 *
 * The message goes to the room's pane through the shared reply loop, so its answer lands back in this chat — in the
 * topic it came from — and nowhere else.
 */
import { statSync } from "node:fs";

import type { DoriConfig } from "./config.ts";
import { type Http, fetchHttp } from "./messenger/http.ts";
import { forPane } from "./messenger/channel.ts";
import { sessionPathForPaneWhenReady } from "./messenger/pane.ts";
import { keyOf, startReplyLoop } from "./messenger/reply-loop.ts";
import {
  type Pending,
  note,
  pendingPath,
  readPending,
  readPendingStrict,
  writePending,
} from "./messenger/room-state.ts";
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

/**
 * True when this message is still waiting for its answer, so an edit of it has not been answered yet. The reply loop keys
 * pending entries by the chat and the Telegram message id, which is what `keyOf` builds from.
 */
const stillPending = (stateDir: string, i: TgInbound): boolean => {
  const messageId = String(i.messageId ?? i.updateId);
  return readPending(pendingPath(stateDir, "telegram")).some(
    (p) => p.channel === String(i.chat) && p.messageId === messageId,
  );
};

/** One message handed over and remembered, so a one-shot pass can wait for exactly its own answers. */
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
  // A previous run's pending entry must never be answered by this one: its `offset` points into a log this run did not
  // write, so the reply loop would post whatever the pane said last — a different, later message's answer — into the
  // room. Only an entry that can no longer be answered is dropped: its log is gone, or the log is shorter than the
  // offset (nothing it points at exists any more). An entry whose pane simply has not written yet is still in flight —
  // the reply loop waits up to 20 minutes — so it keeps its place across a restart.
  //
  // This runs before the reply loop starts, so no read can see the file in its pre-prune shape.
  const pendingFile = pendingPath(config.stateDir, "telegram");
  const kept: Pending[] = [];
  for (const p of readPending(pendingFile)) {
    let size: number | undefined;
    try {
      size = statSync(p.sessionPath).size;
    } catch {
      // A log removed between the existence check and the stat is "not kept", not a crash out of the CLI.
      size = undefined;
    }
    if (p.sessionPath !== "" && size !== undefined && size >= p.offset) {
      kept.push(p);
      continue;
    }
    note(
      config.stateDir,
      size === undefined
        ? `dropped a pending answer for ${p.messageId}: its session log is gone`
        : `dropped a pending answer for ${p.messageId}: its session log is shorter than the entry's offset`,
      "telegram",
    );
  }
  writePending(pendingFile, kept);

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
      // An edit replaces a message already answered: asking again would post a second answer to the same question. But
      // an edit that arrives while the message is still pending is the owner fixing a typo or adding the detail it was
      // missing, and answering the old text would be an answer to a question he no longer asked — so that one is handed
      // over, and the reply loop's own duplicate guard keeps it from becoming a second answer once the first is out.
      if (i.kind !== "message" && !stillPending(config.stateDir, i)) return;
      chain = chain.then(async () => {
        const taken = await handOver(deps, replies, i, rts).catch((e) => {
          note(config.stateDir, `hand-over failed: ${String(e)}`, "telegram");
          console.log(`WARN hand-over failed for ${i.updateId}: ${String(e)}`.slice(0, 300));
          return undefined;
        });
        // A hand-over the pane refused (no log, a draft in the box) leaves the owner with silence: the offset has already
        // advanced, so the message never comes again. Say it on stdout, where a monitor sees it, not only in a log file
        // nothing watches.
        if (taken === undefined) {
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
        if (taken !== undefined && oneShot) owed.add(keyOf({ channel: String(i.chat), messageId: taken }));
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

/**
 * `dori inbound slack`: the poll, and what happens to what it returns. Hand-overs run one at a time, because `handOff`
 * types into a single pane and the pending list is read-modify-written; two at once can lose a message from that list
 * or land in the pane's draft. A message the reply loop will answer is logged to the room's file (as Discord does), not
 * printed as `INBOUND`, so the documented monitor does not also wake the lead for a question it will answer anyway.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

import type { DoriConfig } from "./config.ts";
import { forPane } from "./messenger/channel.ts";
import { addHandled, readHandled } from "./messenger/handled-set.ts";
import { type Http, fetchHttp } from "./messenger/http.ts";
import { sessionPathForPaneWhenReady } from "./messenger/pane.ts";
import { keyOf, startReplyLoop } from "./messenger/reply-loop.ts";
import { note, pendingPath, pruneDeadPending, readPendingStrict } from "./messenger/room-state.ts";
import { Slack, type SlackAuth } from "./messenger/slack.ts";
import { slackChannel } from "./messenger/slack-channel.ts";
import { type OwnerGate, slackIdentity } from "./messenger/slack-identity.ts";
import { type Inbound, pollSlackInbound } from "./messenger/slack-inbound.ts";
import type { ThreadLedger } from "./messenger/thread-ledger.ts";
import { adaptSlack } from "./messenger/unified.ts";
import { routerOptionsFromEnv, routeTag } from "./router.ts";
import type { Clock, Runner } from "./run.ts";
import { runtimesOf } from "./run.ts";

/**
 * How long one pass waits for the answers it is owed, in poll periods. A loop pass waits a few: its reply loop keeps
 * running after the pass returns, so there is nothing to wait for. A one-shot pass is the process's whole life, so it
 * waits longer for the answer before exiting — but finitely, never for the twenty minutes the reply loop itself allows.
 */
const LOOP_DRAIN_POLLS = 4;
const ONE_SHOT_DRAIN_POLLS = 40;

export type SlackInboundDeps = {
  readonly config: DoriConfig;
  readonly auth: SlackAuth;
  readonly clock: Clock;
  readonly run: Runner;
  readonly http?: Http;
  readonly ledger: ThreadLedger;
  readonly rts?: ReturnType<typeof runtimesOf>;
  readonly pollMs?: number;
  readonly log?: (line: string) => void;
  readonly print?: (line: string) => void;
  readonly handled?: Set<string>;
  /** The owner's Slack user id plus the fail-closed flag: only that person's messages are requests. Required — an
   * omitted gate read as "no filter", which is the fail-open shape this type exists to prevent. */
  readonly ownerGate: OwnerGate;
  /**
   * Ends the watcher from outside, the way a signal would: resolved means stop after the current pass. A test drives
   * this instead of throwing out of the loop, which left the reply loop running behind the process.
   */
  readonly until?: Promise<void>;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly die: (message: string) => never;
};

const idOf = (i: Inbound): string => i.ts || `${i.channel}:${i.threadTs ?? "-"}`;

const handOver = async (
  deps: SlackInboundDeps,
  replies: ReturnType<typeof startReplyLoop>,
  i: Inbound,
  rts: ReturnType<typeof runtimesOf>,
): Promise<string | undefined> => {
  const sessionLog = await sessionPathForPaneWhenReady(deps.config, rts);
  if (!sessionLog) {
    note(deps.config.stateDir, `no session log for the room's pane; ${i.channel}/${i.ts} not handed over`, "slack");
    return undefined;
  }
  const messageId = idOf(i);
  const taken = await replies.enqueue(
    {
      platform: "slack",
      room: i.channel,
      messageId,
      ...(i.threadTs === undefined ? {} : { thread: i.threadTs }),
      author: i.user ?? "",
      text: forPane(i.text ?? ""),
    },
    sessionLog,
  );
  if (!taken) {
    note(deps.config.stateDir, `the lane did not take ${messageId}; not handed over`, "slack");
    return undefined;
  }
  return messageId;
};

/**
 * `owed` is cleared before the wait: an id left unanswered by one pass would otherwise be pending forever, and every
 * later pass would block for the whole bound — a watcher that never polls again. Only this pass's ids are waited on, so
 * a stale entry from an earlier run is not its to answer either.
 */
const drain = async (deps: SlackInboundDeps, owed: Set<string>, boundMs: number): Promise<void> => {
  if (owed.size === 0) return;
  const started = deps.clock.now();
  const path = pendingPath(deps.config.stateDir, "slack");
  const mine = new Set(owed);
  owed.clear();
  let unreadable = 0;
  while (deps.clock.now() - started < boundMs) {
    const pending = readPendingStrict(path);
    // The reply loop rewrites this file after every batch, so one unlucky read is not "nothing owed": it would end a
    // one-shot pass before its answer is posted.
    if (pending === undefined) {
      if (++unreadable > 3) return;
      await deps.clock.sleep(deps.pollMs ?? 1_500);
      continue;
    }
    unreadable = 0;
    // `keyOf` carries the channel: another channel's same-numbered entry must not satisfy this wait.
    if (!pending.some((p) => mine.has(keyOf(p)))) return;
    await deps.clock.sleep(deps.pollMs ?? 1_500);
  }
};

export const runSlackInbound = async (deps: SlackInboundDeps, minutes: number): Promise<void> => {
  const { config, clock, die: dieOf, env } = deps;
  const log = deps.log ?? ((line: string) => console.log(line));
  const print = deps.print ?? ((line: string) => console.log(line));
  const slack = new Slack(deps.http ?? fetchHttp, clock, deps.auth, undefined, deps.ledger);
  const rts = deps.rts ?? runtimesOf({ run: deps.run, clock, config });
  const told = new Set<string>();
  const warn = (message: string) => {
    if (!told.has(message)) console.log(`WARN ${message}`.slice(0, 300));
    told.add(message);
  };
  let self: Awaited<ReturnType<typeof slackIdentity>>;
  try {
    self = await slackIdentity(slack, warn);
  } catch (e) {
    const why = String((e as Error).message ?? e);
    warn(why);
    return dieOf(`slack identity could not be read: ${why}`);
  }
  // The reply loop's own poll period, not a second default: the drain waits in the same beats it does. They had drifted
  // (500 here, 1_500 in the loop), so "four poll periods" was two seconds in production rather than six.
  const pollMs = deps.pollMs ?? 1_500;
  pruneDeadPending(config.stateDir, "slack");
  const replies = startReplyLoop({
    channel: slackChannel(slack),
    stateName: "slack",
    stateDir: config.stateDir,
    config,
    rts,
    pollMs,
  });
  console.log("INBOUND_READY slack");

  let chain: Promise<void> = Promise.resolve();
  const owed = new Set<string>();
  const bound = pollMs * (minutes > 0 ? LOOP_DRAIN_POLLS : ONE_SHOT_DRAIN_POLLS);
  const handled = deps.handled ?? readHandled(join(config.stateDir, "slack-handled.json"));
  const gate = deps.ownerGate;
  let stopped = false;
  void deps.until?.then(() => {
    stopped = true;
  });
  try {
    do {
      if (stopped) break;
      try {
        for (const i of await pollSlackInbound(slack, deps.ledger, { ...self, warn, handled })) {
          const line = `INBOUND ${i.source} ${i.channel} ${i.threadTs ?? "-"} ${i.ts || "-"} ${i.user ?? "-"} ${JSON.stringify((i.text ?? "").slice(0, 200))}${i.source === "unread" ? "" : routeTag(adaptSlack(i).message, routerOptionsFromEnv(env))}`;
          if (i.source === "unread") {
            print(line);
            continue;
          }
          log(line);
          // Only the owner's own messages are requests: another bot's post that is handed over gets answered, that answer is
          // received again, and two bots answer each other forever (2026-11-17 상디). `refuseAll` is a malformed or unset
          // owner id: take nothing rather than everything. Each logged-and-refused message is recorded as handled, so a room
          // the receiver is not answering is logged once per message, not once per poll.
          if (gate.refuseAll === true || i.bot === true || (gate.ownerId !== undefined && i.user !== gate.ownerId)) {
            if (!handled.has(`${i.channel}:${i.ts}`)) {
              handled.add(`${i.channel}:${i.ts}`);
              addHandled(join(config.stateDir, "slack-handled.json"), [`${i.channel}:${i.ts}`]);
            }
            continue;
          }
          chain = chain
            .then(async () => {
              const taken = await handOver(deps, replies, i, rts).catch((e) => {
                note(config.stateDir, `hand-over failed: ${String(e)}`, "slack");
                return undefined;
              });
              // A refused hand-over (a draft in the pane, no agent) is an ordinary state, and the poll has already advanced
              // the ledger: without this the message would reach nobody at all. The line is printed ONCE and then recorded
              // like a taken message, for both sources: the lead can still answer it with `dori send`, and the room is not
              // re-printed every minute until Slack stops calling it unread.
              if (taken === undefined) {
                if (!handled.has(`${i.channel}:${i.ts}`)) {
                  print(line);
                  handled.add(`${i.channel}:${i.ts}`);
                  addHandled(join(config.stateDir, "slack-handled.json"), [`${i.channel}:${i.ts}`]);
                }
              } else {
                owed.add(keyOf({ channel: String(i.channel), messageId: taken }));
                // Persisted so the next pass, and a restarted receiver, do not hand the same message over again.
                handled.add(`${i.channel}:${i.ts}`);
                addHandled(join(config.stateDir, "slack-handled.json"), [`${i.channel}:${i.ts}`]);
              }
            })
            .catch((e) => note(config.stateDir, `hand-over chain failed: ${String(e)}`, "slack"));
        }
        await chain;
        await drain(deps, owed, bound);
      } catch (e) {
        // A pass that throws must not end the watcher: nobody would notice until someone re-armed the monitor by hand.
        // The identity check above is the only hard failure; anything after it is logged and the next pass tries again.
        const why = String((e as Error).message ?? e);
        warn(`slack inbound pass failed: ${why}`);
        note(config.stateDir, `slack inbound pass failed: ${why}`, "slack");
      }
      if (minutes > 0) {
        // The wait between passes must yield to a stop, or a watcher told to end sits in a minute-long sleep first.
        await Promise.race([clock.sleep(minutes * 60_000), deps.until ?? new Promise<void>(() => {})]);
      }
    } while (minutes > 0);
  } finally {
    // The reply loop owns a timer and a pending file: it must be stopped on the way out even when a pass threw out of the
    // loop body, or a crashed watcher leaves it polling behind the caller's back.
    replies.stop();
  }
};

export const slackInboundLog = (config: DoriConfig): ((line: string) => void) => {
  // Handed-over messages reach only this file (the monitor sees unread counts), so a missing directory or a permissions
  // error would make the room silently unobservable. Create the directory once, and say so once if writing still fails.
  // The two failures are tracked apart: a failed mkdir must not silence the append warning, which is the one that says
  // the room's only record is actually being lost.
  const file = join(config.stateDir, "..", "logs", "slack-inbound.log");
  let appendWarned = false;
  try {
    mkdirSync(dirname(file), { recursive: true });
  } catch (e) {
    console.log(`WARN slack-inbound.log directory cannot be created: ${String(e)}`.slice(0, 300));
  }
  return (line: string) => {
    try {
      appendFileSync(file, `${line}\n`);
    } catch (e) {
      if (appendWarned) return;
      appendWarned = true;
      console.log(`WARN slack-inbound.log cannot be written: ${String(e)}`.slice(0, 300));
    }
  };
};

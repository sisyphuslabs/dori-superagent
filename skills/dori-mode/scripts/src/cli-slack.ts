/**
 * `dori inbound slack`: the poll, and what happens to what it returns. Hand-overs run one at a time, because `handOff`
 * types into a single pane and the pending list is read-modify-written; two at once can lose a message from that list
 * or land in the pane's draft. A message the reply loop will answer is logged to the room's file (as Discord does), not
 * printed as `INBOUND`, so the documented monitor does not also wake the lead for a question it will answer anyway.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

import type { DoriConfig } from "./config.ts";
import { readHandled } from "./messenger/handled-set.ts";
import { type Http, fetchHttp } from "./messenger/http.ts";
import { note, pruneDeadPending } from "./messenger/room-state.ts";
import { Slack, type SlackAuth } from "./messenger/slack.ts";
import { slackChannel } from "./messenger/slack-channel.ts";
import { type OwnerGate, ownerIdRefusal, slackIdentity } from "./messenger/slack-identity.ts";
import { startReplyLoop } from "./messenger/reply-loop.ts";
import { runSlackPass } from "./messenger/slack-pass.ts";
import type { ThreadLedger } from "./messenger/thread-ledger.ts";
import { runtimesOf } from "./run.ts";
import type { Clock, Runner } from "./run.ts";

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
  /** The owner gate, resolved once at startup: `owner` (a member id — `U…` or Grid `W…`), `refuse` (unset or not a Slack id:
   * one warning, takes nothing, keeps running), or `not-user-id` (a prefix that can never match a person's message: the
   * receiver refuses to start before its first request, in `runSlackInbound`'s first lines). Required — an omitted gate read
   * as "no filter", which is the fail-open shape this type exists to prevent. */
  readonly ownerGate: OwnerGate;
  /**
   * Ends the watcher from outside, the way a signal would: resolved means stop after the current pass. A test drives
   * this instead of throwing out of the loop, which left the reply loop running behind the process.
   */
  readonly until?: Promise<void>;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly die: (message: string) => never;
};

export const runSlackInbound = async (deps: SlackInboundDeps, minutes: number): Promise<void> => {
  const { config, clock, die: dieOf, env } = deps;
  // Before the first request: an id that is never a member id names nobody, so every message would be held back. Say that
  // once and stop, rather than running a receiver that looks healthy and answers nothing.
  if (deps.ownerGate.kind === "not-user-id") dieOf(ownerIdRefusal(deps.ownerGate.prefix));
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

  const chain: { value: Promise<void> } = { value: Promise.resolve() };
  const owed = new Set<string>();
  const boundMs = pollMs * (minutes > 0 ? LOOP_DRAIN_POLLS : ONE_SHOT_DRAIN_POLLS);
  const handled = deps.handled ?? readHandled(join(config.stateDir, "slack-handled.json"));
  let stopped = false;
  void deps.until?.then(() => {
    stopped = true;
  });
  const pass = { config, clock, ledger: deps.ledger, rts, gate: deps.ownerGate, env, print, log, warn };
  try {
    do {
      if (stopped) break;
      try {
        await runSlackPass(pass, { self, slack, replies, handled, boundMs, pollMs }, chain, owed);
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

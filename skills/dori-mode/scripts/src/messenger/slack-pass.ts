/**
 * One pass of `dori inbound slack`: read what the room says, decide what is a request, hand it to the pane, and keep a
 * receipt of what was read. The poll's lifetime — the drain bound, the stop signal, the reply loop — stays in
 * `cli-slack.ts`; this is the body of the loop it runs.
 */
import { join } from "node:path";

import type { DoriConfig } from "../config.ts";
import { routerOptionsFromEnv, routeTag } from "../router.ts";
import type { ChosenRuntimes, Clock } from "../run.ts";
import { forPane } from "./channel.ts";
import { passKeys } from "./handled-set.ts";
import { sessionPathForPaneWhenReady } from "./pane.ts";
import { keyOf, type ReplyLoop } from "./reply-loop.ts";
import { note, pendingPath, readPendingStrict } from "./room-state.ts";
import type { Slack } from "./slack.ts";
import type { OwnerGate, SlackIdentity } from "./slack-identity.ts";
import { type Inbound, type InboundOptions, pollSlackInbound } from "./slack-inbound.ts";
import type { ThreadLedger } from "./thread-ledger.ts";
import { adaptSlack } from "./unified.ts";

export type SlackPassDeps = {
  readonly config: DoriConfig;
  readonly clock: Clock;
  readonly ledger: ThreadLedger;
  readonly rts: ChosenRuntimes;
  readonly gate: OwnerGate;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly print: (line: string) => void;
  readonly log: (line: string) => void;
  readonly warn: (message: string) => void;
};

export type SlackPassRun = {
  readonly self: SlackIdentity;
  readonly slack: Slack;
  readonly replies: ReplyLoop;
  readonly handled: Set<string>;
  readonly boundMs: number;
  readonly pollMs: number;
  /** Defaults to this module's poll; a test replaces the room's answer with its own posts. */
  readonly poll?: (opts: InboundOptions) => Promise<Inbound[]>;
};

type HandOver = (i: Inbound) => Promise<string | undefined>;

const idOf = (i: Inbound): string => i.ts || `${i.channel}:${i.threadTs ?? "-"}`;

const handOver = async (deps: SlackPassDeps, replies: ReplyLoop, i: Inbound): Promise<string | undefined> => {
  const sessionLog = await sessionPathForPaneWhenReady(deps.config, deps.rts);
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
export const drain = async (deps: SlackPassDeps, boundMs: number, pollMs: number, owed: Set<string>): Promise<void> => {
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
      await deps.clock.sleep(pollMs);
      continue;
    }
    unreadable = 0;
    // `keyOf` carries the channel: another channel's same-numbered entry must not satisfy this wait.
    if (!pending.some((p) => mine.has(keyOf(p)))) return;
    await deps.clock.sleep(pollMs);
  }
};

/**
 * One pass. Keys are persisted as soon as their hand-overs have settled and again in `finally` — a restart in the drain
 * window must not re-hand a message that was already handed over. The `finally` is what keeps a pass that throws
 * part-way: dropping it would re-answer those messages after a restart.
 */
export const runSlackPass = async (
  deps: SlackPassDeps,
  pass: SlackPassRun,
  /** Across passes: each pass's hand-overs settle when it awaits this before draining. */
  chain: { value: Promise<void> },
  owed: Set<string>,
  /** For a test that must hold the pass between hand-over and drain. */
  handOverFor: HandOver = (i) => handOver(deps, pass.replies, i),
): Promise<void> => {
  const handledFile = join(deps.config.stateDir, "slack-handled.json");
  const recorded = passKeys(pass.handled);
  const onFail = (why: string) => {
    deps.warn(`slack handled-file write failed: ${why}`);
    note(deps.config.stateDir, `slack handled-file write failed: ${why}`, "slack");
  };
  const poll = pass.poll ?? ((opts: InboundOptions) => pollSlackInbound(pass.slack, deps.ledger, opts));
  try {
    for (const i of await poll({ ...pass.self, handled: pass.handled, warn: deps.warn })) {
      const head = `INBOUND ${i.source} ${i.channel} ${i.threadTs ?? "-"} ${i.ts || "-"} ${i.user ?? "-"} ${JSON.stringify((i.text ?? "").slice(0, 200))}`;
      if (i.source === "unread") {
        deps.print(head);
        continue;
      }
      // Only the owner's own messages are requests: a bot's post answered makes two bots answer each other forever
      // (2026-11-17 상디). `refuseAll` takes nothing. A refused post is logged, recorded, and not worth a router pass.
      const gate = deps.gate;
      if (gate.refuseAll === true || i.bot === true || (gate.ownerId !== undefined && i.user !== gate.ownerId)) {
        deps.log(head);
        recorded.take(`${i.channel}:${i.ts}`);
        continue;
      }
      const line = head + routeTag(adaptSlack(i).message, routerOptionsFromEnv(deps.env));
      deps.log(line);
      chain.value = chain.value
        .then(async () => {
          const taken = await handOverFor(i).catch((e) => {
            note(deps.config.stateDir, `hand-over failed: ${String(e)}`, "slack");
            return undefined;
          });
          // A refused hand-over (draft in the pane, no agent) is ordinary, and the poll has advanced the ledger:
          // without this the message reaches nobody. The line is printed ONCE and then recorded like a taken message,
          // for both sources: the lead can still answer it with `dori send`, and the room is not reprinted each minute.
          if (taken === undefined) {
            if (recorded.take(`${i.channel}:${i.ts}`)) deps.print(line);
          } else {
            owed.add(keyOf({ channel: String(i.channel), messageId: taken }));
            recorded.take(`${i.channel}:${i.ts}`);
          }
        })
        .catch((e) => note(deps.config.stateDir, `hand-over chain failed: ${String(e)}`, "slack"));
    }
    await chain.value;
    // Before the drain's wait, not after: a message handed over now is recorded now, so a restart in a minute-long
    // wait cannot hand it over a second time. The `finally` below covers the drain and the throw path (flush clears
    // what it wrote, so this second flush writes nothing).
    recorded.flush(handledFile, onFail);
    await drain(deps, pass.boundMs, pass.pollMs, owed);
  } finally {
    recorded.flush(handledFile, onFail);
  }
};

import { MessengerError } from "./http.ts";
import type { Slack } from "./slack.ts";
import { fromOtherSlackIdentity, type SlackIdentity } from "./slack-identity.ts";
import { type LedgerThread, type ThreadLedger, tsAfter } from "./thread-ledger.ts";

export type Inbound = {
  readonly source: "threads-view" | "own-thread" | "unread";
  readonly channel: string;
  readonly ts: string;
  readonly threadTs?: string | undefined;
  readonly user?: string | undefined;
  readonly text?: string | undefined;
};

type Msg = {
  readonly ts?: string;
  readonly thread_ts?: string;
  readonly user?: string;
  readonly text?: string;
  readonly bot_id?: string;
  readonly app_id?: string;
  readonly bot_profile?: { readonly app_id?: string };
  readonly subtype?: string;
  readonly channel?: string;
};
type ThreadView = { readonly root_msg?: Msg & { readonly channel?: string }; readonly unread_replies?: readonly Msg[] };
type Counted = { readonly id: string; readonly has_unreads?: boolean; readonly mention_count?: number };

export type InboundOptions = SlackIdentity & {
  readonly threadsViewLimit?: number;
  /** Told when a call is skipped because this token cannot make it; the caller decides how often to repeat it. */
  readonly warn?: (message: string) => void;
};

/**
 * A user-token-only method (the threads view, the unread counts) answers a bot token `not_allowed_token_type` (#180).
 * That one refusal reads as an empty answer, so the ledger walk a bot token can do still runs; any other failure is
 * rethrown, because an inbox that goes quiet on a revoked token or a dead network hides exactly what must be seen.
 */
async function userTokenOnly(
  slack: Slack,
  method: string,
  params: Record<string, unknown>,
  skipped: string,
  warn: InboundOptions["warn"],
): Promise<Record<string, unknown>> {
  try {
    return await slack.call(method, params);
  } catch (e) {
    if (!(e instanceof MessengerError) || e.code !== "not_allowed_token_type") throw e;
    warn?.(
      `slack ${method}: not_allowed_token_type (a bot token); skipping ${skipped}, replies in own threads still arrive`,
    );
    return {};
  }
}

/**
 * Lines a person is waiting on (unread DMs, group DMs and mention counts) versus thread replies. A busy listener's output is batched
 * and truncated by the watcher reading it, so a DM printed after a burst of thread replies can be cut off unseen;
 * `--rest-to FILE` sends the chatter to its own file and keeps stdout to the lines that must never wait.
 */
const PRIORITY: ReadonlySet<Inbound["source"]> = new Set(["unread"]);

export const splitInbound = (all: readonly Inbound[]): { readonly priority: Inbound[]; readonly rest: Inbound[] } => ({
  priority: all.filter((i) => PRIORITY.has(i.source)),
  rest: all.filter((i) => !PRIORITY.has(i.source)),
});

export const formatSlackInbound = (i: Inbound): string =>
  `INBOUND ${i.source} ${i.channel} ${i.threadTs ?? "-"} ${i.ts || "-"} ${i.user ?? "-"} ${JSON.stringify((i.text ?? "").slice(0, 200))}`;

/**
 * Prints one poll's lines, priority first. With `rest`, the other lines go there in one write; if that write fails they
 * go to `out` instead, because the poll has already marked them seen and would never fetch them again.
 */
export const writeInbound = (
  all: readonly Inbound[],
  out: (line: string) => void,
  rest?: (text: string) => void,
): void => {
  const split = splitInbound(all);
  for (const i of split.priority) out(formatSlackInbound(i));
  if (split.rest.length === 0) return;
  if (rest) {
    try {
      rest(split.rest.map((i) => `${formatSlackInbound(i)}\n`).join(""));
      return;
    } catch (e) {
      out(`WARN --rest-to: ${e instanceof Error ? e.message : String(e)}; printing thread replies here`.slice(0, 300));
    }
  }
  for (const i of split.rest) out(formatSlackInbound(i));
};

const allReplies = async (slack: Slack, t: LedgerThread): Promise<Msg[]> => {
  const all: Msg[] = [];
  let cursor = "";
  do {
    const page = (await slack.call("conversations.replies", {
      channel: t.channel,
      ts: t.rootTs,
      oldest: t.seenTs,
      inclusive: false,
      limit: 50,
      ...(cursor ? { cursor } : {}),
    })) as { messages?: readonly Msg[]; response_metadata?: { next_cursor?: string } };
    all.push(...(page.messages ?? []));
    cursor = page.response_metadata?.next_cursor ?? "";
  } while (cursor);
  return all;
};

export const pollSlackInbound = async (
  slack: Slack,
  ledger: ThreadLedger,
  opts: InboundOptions,
): Promise<Inbound[]> => {
  const out: Inbound[] = [];
  const seen = new Set<string>();
  const add = (i: Inbound) => {
    const k = `${i.channel}:${i.ts}`;
    if (seen.has(k)) return;
    seen.add(k);
    out.push(i);
  };
  const fromOthers = (m: Msg) => fromOtherSlackIdentity(m, opts);

  const limit = opts.threadsViewLimit ?? 20;
  const view = (await userTokenOnly(
    slack,
    "subscriptions.thread.getView",
    { limit },
    "the threads view",
    opts.warn,
  )) as {
    threads?: readonly ThreadView[];
  };
  for (const t of view.threads ?? []) {
    const channel = t.root_msg?.channel;
    if (!channel) continue;
    // The view may not show every unread reply, so it does not move a thread's place: only the thread itself does, below.
    for (const m of t.unread_replies ?? []) {
      if (!m.ts || !fromOthers(m)) continue;
      add({ source: "threads-view", channel, ts: m.ts, threadTs: m.thread_ts, user: m.user, text: m.text });
    }
  }

  for (const t of await ledger.list()) {
    let newest = t.seenTs;
    // Every page before the place moves: Slack may give the newest page first.
    for (const m of await allReplies(slack, t)) {
      if (!m.ts || !tsAfter(m.ts, t.seenTs)) continue;
      if (tsAfter(m.ts, newest)) newest = m.ts;
      if (fromOthers(m))
        add({ source: "own-thread", channel: t.channel, ts: m.ts, threadTs: t.rootTs, user: m.user, text: m.text });
    }
    if (newest !== t.seenTs) await ledger.markSeen(t.channel, t.rootTs, newest);
  }

  const counts = (await userTokenOnly(slack, "client.counts", {}, "the unread counts", opts.warn)) as {
    channels?: readonly Counted[];
    ims?: readonly Counted[];
    mpims?: readonly Counted[];
  };
  for (const c of [
    ...(counts.ims ?? []),
    ...(counts.mpims ?? []),
    ...(counts.channels ?? []).filter((c) => (c.mention_count ?? 0) > 0),
  ]) {
    if (c.has_unreads || (c.mention_count ?? 0) > 0)
      add({ source: "unread", channel: c.id, ts: "", text: `${c.mention_count ?? 0} mention(s), unread` });
  }
  return out;
};

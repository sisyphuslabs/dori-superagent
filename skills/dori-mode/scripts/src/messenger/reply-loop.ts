/**
 * One reply loop for every messenger: the pane is handed a room message, the loop waits for the turn to end, reads the
 * answer from the pane's own session log, and posts it back into the room the message came from — never anywhere else.
 * Each messenger only supplies its channel (prompt wording, body limit, its own send); its receiving program stays its
 * own, so one messenger going down leaves the others running.
 *
 * The pane is told where to read the message (its session log, from the offset the message is logged at) so the answer
 * can be found without guessing which assistant text belongs to which message. The answer is read from that log, not
 * the screen, so a long answer arrives whole.
 */
import type { SessionRef } from "../../../../../src/runtime/types.ts";
import type { DoriConfig } from "../config.ts";
import type { ChosenRuntimes } from "../run.ts";
import { statusLookup } from "../sessions.ts";
import { lastAnswer, sessionSize } from "./answer-log.ts";
import type { Channel, RoomMessage, RoomTarget } from "./channel.ts";
import { postAnswer } from "./channel.ts";
import { handOff } from "./handoff.ts";
import { resolveLeadRef } from "./pane.ts";
import { note, type Pending, pendingPath, readPending, writePending } from "./room-state.ts";

const POLL_MS = 1_500;
const MAX_WAIT_MS = 20 * 60 * 1000;
/** Idle reads in a row (one poll apart) before a turn counts as finished. */
const IDLE_READS = 2;

export type ReplyLoop = {
  readonly stop: () => void;
  /** Hands one room message to the pane and remembers it until its answer is posted. */
  readonly enqueue: (message: RoomMessage, sessionLog: string) => Promise<boolean>;
};

export type LoopOptions = {
  readonly channel: Channel;
  /** The pending list's own name (`discord`, `telegram`, `slack`): one messenger never reads another's. */
  readonly stateName: string;
  readonly stateDir: string;
  readonly config: DoriConfig;
  readonly rts: ChosenRuntimes;
  readonly pollMs?: number;
};

export type Batch = {
  readonly room: string;
  readonly sessionPath: string;
  readonly items: readonly Pending[];
  /** Where the earliest message's turn began: the turn's last answer is read after it. */
  readonly from: number;
  /** The newest message: the one answer is posted as its reply. */
  readonly replyTo: string;
};

const older = (a: Pending, b: Pending): number =>
  a.offset - b.offset || a.messageId.length - b.messageId.length || (a.messageId < b.messageId ? -1 : 1);

/**
 * Every message waiting at once in one room, one thread and one session log is waiting for the same turn: they are
 * greeted by one answer, read from where the earliest one was handed over, and posted as a reply to the newest.
 *
 * The thread is part of the group, not just the channel: a Slack thread lives inside its channel's id, so two questions in
 * two threads of one channel are two conversations. Grouping by channel alone answered them with one reply and posted it
 * into the newest thread only, silently dropping the other (2026-12-04).
 */
export const batches = (pending: readonly Pending[]): Batch[] => {
  const groups = new Map<string, Pending[]>();
  for (const p of pending) {
    const k = `${p.channel}\u0000${p.thread ?? ""}\u0000${p.sessionPath}`;
    groups.set(k, [...(groups.get(k) ?? []), p]);
  }
  return [...groups.values()].map((items) => {
    const sorted = [...items].sort(older);
    const last = sorted.at(-1) as Pending;
    return {
      room: last.channel,
      sessionPath: last.sessionPath,
      items: sorted,
      from: Math.min(...sorted.map((i) => i.ownFrom ?? i.offset)),
      replyTo: last.messageId,
    };
  });
};

const targetOf = (channel: Channel, p: Pending): RoomTarget => ({
  platform: channel.platform,
  room: p.channel,
  messageId: p.messageId,
  ...(p.thread === undefined ? {} : { thread: p.thread }),
});

/**
 * A pending entry's key: a message id is unique inside its room only, and two rooms that happen to share one collided
 * when this was the bare id — the second was dropped from pending, its answer counted as posted, and the owed set
 * matched the wrong room. Exported so the receiver's own drain uses the same key instead of drifting.
 */
export const keyOf = (p: { readonly channel: string; readonly messageId: string }): string =>
  `${p.channel}\u0000${p.messageId}`;

export const startReplyLoop = (opts: LoopOptions): ReplyLoop => {
  const { channel, config, rts, stateDir } = opts;
  const pollMs = opts.pollMs ?? POLL_MS;
  const path = pendingPath(stateDir, opts.stateName);
  // The named pane is looked up again whenever the loop needs it: a lane renamed or reopened gets a new address, and
  // the name is what stays the same.
  const pane = async (): Promise<SessionRef | undefined> =>
    (await resolveLeadRef(config, rts).catch(() => undefined))?.ref;
  let stopped = false;
  const posted = new Set<string>();

  const enqueue = async (message: RoomMessage, sessionPath: string): Promise<boolean> => {
    const ref = await pane();
    if (!ref) return false;
    // Read before the hand-off: a working pane answers the next prompt in the turn it is already running, so the
    // answer can land before the hand-off returns. A size read after it would start past that answer, and the next
    // answer written for a later message would be posted as this one's.
    const size = sessionSize(sessionPath);
    const before = (await statusLookup(rts, ref)).status;
    const item: Omit<Pending, "offset" | "ownFrom"> = {
      channel: message.room,
      messageId: message.messageId,
      sessionPath,
      ...(message.thread === undefined ? {} : { thread: message.thread }),
      author: message.author,
      text: message.text,
      ...(message.mentions === undefined ? {} : { mentions: message.mentions }),
      ...(message.replyToAuthor === undefined ? {} : { replyToAuthor: message.replyToAuthor }),
    };
    const sent = await handOff(rts, ref, channel.prompt(message, sessionPath));
    if (!sent) return false;
    const pending = readPending(path);
    // An idle pane starts a turn for this message, so its first answer is this message's. A working pane answers inside
    // the turn it is already running, and the text it writes there may be for an earlier message: only an answer that
    // lands while the pane is still working, or after it has gone idle, can be told apart from that one.
    const own = before === "idle" ? size : undefined;
    writePending(path, [
      ...pending.filter((p) => keyOf(p) !== keyOf({ channel: message.room, messageId: message.messageId })),
      { ...item, offset: size, ...(own === undefined ? {} : { ownFrom: own }) },
    ]);
    return true;
  };

  /**
   * One turn answers every message handed over while it ran: the batch waits for the turn to end, reads its last
   * answer from where the earliest message's turn began, and posts it once, as a reply to the newest message. Each
   * message read that same answer before, so a burst of four got it four times (2026-11-26).
   */
  const answer = async (b: Batch): Promise<boolean> => {
    const started = Date.now();
    let working = false;
    let idleReads = 0;
    const ref = await pane();
    while (!stopped && Date.now() - started < MAX_WAIT_MS) {
      await Bun.sleep(pollMs);
      // A pane that is still working is writing this message's answer; one that has gone idle has finished the turn, and
      // its last answer is the one for this message. Without a lead ref there is no pane to read, and only the log counts.
      const status = ref === undefined ? undefined : (await statusLookup(rts, ref)).status;
      // Nothing is posted while the turn runs: the pane writes a line first ("본문 확인하고 바로 답할게"), goes on with
      // its tools, and writes the real answer last. Posting the first line marked the message done, so the answer
      // stayed in the pane and never reached the room. Two idle reads in a row end the turn, so a pane that blinks
      // idle between two tool calls is not taken for done.
      if (status === "working") {
        working = true;
        idleReads = 0;
        continue;
      }
      if (ref !== undefined && status !== undefined && ++idleReads < IDLE_READS) continue;
      const text = lastAnswer(b.sessionPath, b.from);
      if (!text) {
        if (working) {
          // Dropped without a word before: the pane finished its turn but no answer was found where it was looked for.
          note(stateDir, `no answer found for ${b.replyTo} in ${b.sessionPath}`, opts.stateName);
          return true;
        }
        continue;
      }
      // The same answer is never posted twice for one message: a retry after a failed post, or a second pass over the
      // same entry, would put the same words in the room again.
      if (posted.has(keyOf({ channel: b.room, messageId: b.replyTo }))) return true;
      const others = b.items.map((i) => i.messageId).filter((id) => id !== b.replyTo);
      try {
        const ids = await postAnswer(channel, targetOf(channel, b.items[b.items.length - 1] as Pending), text);
        for (const i of b.items) posted.add(keyOf(i));
        note(
          stateDir,
          `posted ${ids.length} message(s) for ${b.replyTo}${others.length ? ` (with ${others.join(", ")})` : ""}`,
          opts.stateName,
        );
      } catch (e) {
        note(stateDir, `post failed for ${b.replyTo}: ${(e as Error).message}`, opts.stateName);
      }
      return true;
    }
    return false;
  };

  const loop = async (): Promise<void> => {
    while (!stopped) {
      await Bun.sleep(pollMs);
      const pending = readPending(path);
      if (pending.length === 0) continue;
      const done = new Set<string>();
      for (const b of batches(pending)) if (await answer(b)) for (const i of b.items) done.add(keyOf(i));
      // Read again before writing: a message handed over while this pass waited is in the file, not in `pending`.
      writePending(
        path,
        readPending(path).filter((p) => !done.has(keyOf(p))),
      );
    }
  };

  void loop();
  return {
    stop: () => {
      stopped = true;
    },
    enqueue,
  };
};

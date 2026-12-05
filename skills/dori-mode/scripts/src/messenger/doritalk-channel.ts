/**
 * 도리톡's channel: the room is one bot's own room, and the answer is that bot's next post. 도리톡 has no HTTP client
 * here — a post is `doritalk-say --as <bot> "<text>"` — so the send is a command run through an injected runner. A body
 * past the limit is cut by the shared splitter, as the live bridge already does at 3,900.
 *
 * Contract for whoever fills the target: here `RoomTarget.room` is the answering bot's member id — it goes straight to
 * `--as` — not a chat id as on the other messengers. A 도리톡 bot's room is where it answers, so the bot names the room;
 * a receiver that put a room id there would post as a `--as` that is no bot.
 */
import type { Ran, Runner } from "../run.ts";
import type { Channel, RoomMessage } from "./channel.ts";
import { promptOf, roomWhere } from "./channel.ts";

/** One room body's cap; matches the live bridge so a long answer arrives whole in parts. */
export const MAX_DORITALK_CHARS = 3900;

/**
 * One post's budget, a backstop. `doritalk-say` bounds its own hub request (`curl --connect-timeout 10 --max-time 45`),
 * so a hub that never answers normally ends as a curl exit code well inside this; the budget catches whatever else
 * hangs (the key lookup, the photo resize). The reply loop awaits each post in turn, so an unbounded one would stall
 * every 도리톡 answer behind it.
 */
const SEND_TIMEOUT_MS = 60_000;

/**
 * `doritalk-say` exit codes that mean the request may have reached the hub: curl's 28 (operation timed out — the body
 * may be sent and the answer slow), 52 (empty reply) and 56 (receive failure), both after the body went out. A
 * refused connection (7) or an HTTP error (22, `-f`) is a definite failure.
 */
const MAYBE_LANDED: ReadonlySet<number> = new Set([28, 52, 56]);

/** The failure notice's own budget: short, so a hub outage costs the sequential loop one send budget, not two. */
const NOTICE_TIMEOUT_MS = 10_000;

/**
 * `doritalk-say` reads these as modes, not text, and its `case "$1"` runs before it joins the remaining words into the
 * body. An answer that is exactly one of them would be taken for a flag, fail its own argument check and exit 2.
 */
const MODE_WORDS: ReadonlySet<string> = new Set(["--ask", "--status", "--photo"]);

export type DoritalkSay = {
  /** The say command's argv prefix, e.g. `/Users/jib/.local/bin/doritalk-say`. */
  readonly say: string;
  readonly run: Runner;
  /** Overridable so a test can watch a real timeout instead of waiting out the production budget. */
  readonly sendTimeoutMs?: number;
  readonly noticeTimeoutMs?: number;
};

/**
 * A failed post is not retried: the send may well have landed, so a second attempt would put the answer in the room
 * twice — the one thing this loop is built to prevent. The answer is not lost either (the pane's session log keeps it),
 * so what is missing is delivery, and that has to be visible where the answer was wanted: one notice in the room, and
 * the failure then goes up to the loop, which records it before dropping the entry.
 */
/** Which answer the notice is about: a later part's failure leaves the parts before it already in the room. */
const which = (first: boolean): string => (first ? "이 답을" : "이 답의 뒷부분을 (앞부분은 올라갔어요)");

const failedPostNotice = (first: boolean, why: string): string =>
  `${which(first)} 도리톡에 올리지 못했어요 (${why}). 답은 판의 세션기록에 그대로 남아 있습니다.`;

/** A send that may have reached the hub is reported as unconfirmed, not as failed. */
const unconfirmedPostNotice = (first: boolean, why: string): string =>
  `${which(first)} 도리톡에 올렸는지 확인하지 못했어요 (${why}). 안 보이면 판의 세션기록에 그대로 남아 있습니다.`;

/** Why a send ended without a clean exit, in the room's words; `maybe` when the answer may still have landed. */
const outcome = (r: Ran): { readonly maybe: boolean; readonly why: string } => {
  if (r.code === 124)
    return {
      maybe: true,
      why: r.err.startsWith("killed by SIGKILL (timeout)") ? "보내기 시간 초과" : "보내기가 중간에 끊김",
    };
  if (MAYBE_LANDED.has(r.code)) return { maybe: true, why: `허브 응답 없음, curl 종료 ${r.code}` };
  return { maybe: false, why: `doritalk-say 종료 ${r.code}` };
};

export const doritalkChannel = ({
  say,
  run,
  sendTimeoutMs = SEND_TIMEOUT_MS,
  noticeTimeoutMs = NOTICE_TIMEOUT_MS,
}: DoritalkSay): Channel => ({
  platform: "doritalk",
  limit: MAX_DORITALK_CHARS,
  prompt: (m: RoomMessage, sessionPath: string) =>
    promptOf({
      where: roomWhere("도리톡 수신", m, "방"),
      m,
      sessionPath,
      answerHint: "도리톡으로 올라갑니다",
    }),
  post: async (t, part, first) => {
    const tell = async (notice: string): Promise<void> => {
      await run([say, "--as", t.room, notice], { timeoutMs: noticeTimeoutMs, killGroup: true }).catch(() => undefined);
    };
    const warnRoom = (why: string): Promise<void> => tell(failedPostNotice(first, why));
    // `--as <bot>` takes the next token as the bot, so the body is the first word the command sees after it. A body that
    // is exactly a mode word cannot be sent as text: refuse it here, where the reason can be named, rather than letting
    // `doritalk-say` exit 2 on its usage check and the answer vanish into a generic failure.
    if (MODE_WORDS.has(part)) {
      await warnRoom(`${part} 는 명령 플래그라 본문으로 보낼 수 없음`);
      throw new Error(`doritalk-say would read the body ${part} as a mode flag; the answer was not posted`);
    }
    const r = await run([say, "--as", t.room, part], { timeoutMs: sendTimeoutMs, killGroup: true });
    if (r.code === 0) return [t.room];
    const o = outcome(r);
    await (o.maybe ? tell(unconfirmedPostNotice(first, o.why)) : warnRoom(o.why));
    throw new Error(`doritalk-say failed for ${t.room} (${r.code}): ${r.err.slice(0, 160)}`);
  },
});

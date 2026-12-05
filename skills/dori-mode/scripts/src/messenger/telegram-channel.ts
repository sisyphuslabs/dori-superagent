/**
 * Telegram's channel: the room is a chat, and an answer goes back into the topic the message came from, so it lands
 * beside the question instead of in General. A body is still cut: Telegram rejects anything past 4096 characters, and a
 * long answer is split into parts that arrive in order rather than refused.
 */
import type { Channel, RoomMessage } from "./channel.ts";
import { promptOf, roomWhere } from "./channel.ts";
import type { Telegram } from "./telegram.ts";

/** Telegram rejects a message body past 4096 characters; the shared splitter cuts on this. */
export const MAX_TELEGRAM_CHARS = 4096;

/**
 * `Telegram.send` refuses any body containing `$(`, because `guardText` treats that sequence as unsafe — but this text is
 * posted as JSON and never run through a shell, so the refusal protects nothing here. Only that one sequence is rewritten;
 * the backtick look-alike `forPane` applies is for typing into the pane, and rewriting it here would break a code span.
 *
 * The cost, which an owner can see: a code snippet in an answer that contains `$(…)` arrives as `$ (…)`. The cleaner fix
 * is to drop `guardText` from the XML/JSON send paths and keep it only where a shell string is built, but `guardText` is
 * shared with Discord and Slack, so that belongs in its own change rather than this one.
 */
const safeForTelegram = (text: string): string => text.replace(/\$\(/g, "$ (");

export const telegramChannel = (tg: Telegram): Channel => ({
  platform: "telegram",
  // Telegram's own limit for one message body is 4096 characters. Without a limit here the shared splitter would never
  // cut, and Telegram rejects an over-long body outright — the answer is lost.
  limit: MAX_TELEGRAM_CHARS,
  // Applied before the body is split: rewriting a part afterwards could push it past 4096 and the send is rejected.
  format: safeForTelegram,
  prompt: (m: RoomMessage, sessionPath: string) =>
    promptOf({
      where: roomWhere("텔레 수신", m, "채팅"),
      m,
      sessionPath,
      answerHint: "텔레그램으로 올라갑니다",
    }),
  // The room is carried as a string by the shared shape; Telegram takes the chat id as a number, so it is converted
  // here rather than left to the JSON body (a string id is accepted for a chat and rejected for a channel).
  post: async (t, part) => [
    String(
      await tg.send(
        {
          chatId: /^-?\d+$/.test(t.room) ? Number(t.room) : t.room,
          // A group message carries `thread = 1` for General and for any non-forum group (telegram-inbound stamps
          // `threadOf(m) ?? 1`). Sending `message_thread_id: 1` there names a thread that does not exist and Telegram
          // rejects the whole message, losing the answer; only a real forum topic (above General) carries its id.
          ...(t.thread === undefined || t.thread === "1" ? {} : { threadId: Number(t.thread) }),
        },
        part,
      ),
    ),
  ],
});

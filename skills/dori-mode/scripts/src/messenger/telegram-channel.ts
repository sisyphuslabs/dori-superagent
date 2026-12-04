/**
 * Telegram's channel: the room is a chat, and an answer goes back into the topic the message came from, so it lands
 * beside the question instead of in General. Telegram takes an answer whole, so no body is cut.
 */
import type { Channel, RoomMessage } from "./channel.ts";
import { forPane, promptOf, roomWhere } from "./channel.ts";
import type { Telegram } from "./telegram.ts";

/**
 * `Telegram.send` refuses any body containing `$(`, because that text is unsafe to hand to a shell — but an answer is
 * posted, never executed, and the pane quotes shell snippets often. The same look-alike rewrite `forPane` uses keeps
 * the answer readable and sendable instead of dropping it.
 */
const safeForTelegram = (text: string): string => (text.includes("$(") ? forPane(text) : text);

export const telegramChannel = (tg: Telegram): Channel => ({
  platform: "telegram",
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
        safeForTelegram(part),
      ),
    ),
  ],
});

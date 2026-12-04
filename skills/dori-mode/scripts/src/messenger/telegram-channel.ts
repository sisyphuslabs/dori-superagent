/**
 * Telegram's channel: the room is a chat, and an answer goes back into the topic the message came from, so it lands
 * beside the question instead of in General. Telegram takes an answer whole, so no body is cut.
 */
import type { Channel, RoomMessage } from "./channel.ts";
import { promptOf, roomWhere } from "./channel.ts";
import type { Telegram } from "./telegram.ts";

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
          ...(t.thread === undefined ? {} : { threadId: Number(t.thread) }),
        },
        part,
      ),
    ),
  ],
});

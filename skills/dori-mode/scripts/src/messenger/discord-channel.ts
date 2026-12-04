/**
 * Discord's channel: the room is a channel, an answer replies to the message that asked, and a body past 2,000
 * characters is split across messages. A bare domain written without its scheme is made a link, because Discord shows
 * it as plain text otherwise.
 */
import type { Discord } from "./discord.ts";
import type { Channel, RoomMessage } from "./channel.ts";
import { promptOf, roomWhere } from "./channel.ts";

/** Discord refuses a message past 2000 characters; the room is kept for the continuation marker. */
export const MAX_DISCORD_CHARS = 2000;

/**
 * A link written without its scheme ("tokenharbor.ai/models/x") is plain text in Discord, not a link: the owner got an
 * answer whose links could not be opened (11/25). A bare domain with a path, or one starting with www., gets https://.
 * Anything already a link, an e-mail address, or inside `code` is left as it is.
 */
export const linkify = (text: string): string =>
  text
    .split(/(`[^`\n]*`)/)
    .map((part) =>
      part.startsWith("`")
        ? part
        : part.replace(/(?<![\w@/.:-])((?:www\.)?(?:[a-z0-9-]+\.)+[a-z]{2,}(?:\/[^\s·,)\]]*)?)/gi, (m: string) =>
            /^www\./i.test(m) || (m.includes("/") && /\.[a-z]{2,}\//i.test(m)) ? `https://${m}` : m,
          ),
    )
    .join("");

export const discordChannel = (discord: Discord): Channel => ({
  platform: "discord",
  limit: MAX_DISCORD_CHARS,
  prompt: (m: RoomMessage, sessionPath: string) =>
    promptOf({
      where: roomWhere("디코 수신", m, "채널"),
      m,
      sessionPath,
      answerHint: "디코로 올라갑니다",
    }),
  format: linkify,
  post: async (t, part, first) => [await discord.send(t.room, part, first ? t.messageId : undefined)],
});

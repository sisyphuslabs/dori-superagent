/**
 * Slack's channel: the room is a channel, and a threaded question is answered inside its thread. A body past the limit
 * is cut into parts by the shared splitter, because Slack rejects an over-long one outright.
 */
import type { Channel, RoomMessage } from "./channel.ts";
import { promptOf, roomWhere } from "./channel.ts";
import type { Slack } from "./slack.ts";

/**
 * One chat body's cap. Slack's documented limit for a message's `text` is 4,000 characters; 3,900 leaves a margin so a
 * body that is already close does not get rejected after any escaping, and the shared splitter cuts the rest into parts.
 */
export const MAX_SLACK_CHARS = 3900;

export const slackChannel = (slack: Slack): Channel => ({
  platform: "slack",
  // Slack rejects a message body past 4,000 characters, so a limit here is what makes the shared splitter cut an
  // over-long answer into parts instead of losing it; 3,900 keeps a margin under that.
  limit: MAX_SLACK_CHARS,
  prompt: (m: RoomMessage, sessionPath: string) =>
    promptOf({
      where: roomWhere("슬랙 수신", m, "채널"),
      m,
      sessionPath,
      answerHint: "슬랙으로 올라갑니다",
    }),
  // A question posted as a plain channel message has no thread of its own, so the answer is anchored under it by its
  // id — as Discord replies to the asking message — instead of starting a new top-level post.
  post: async (t, part) => [(await slack.post(t.room, part, t.thread ?? t.messageId)).ts],
});

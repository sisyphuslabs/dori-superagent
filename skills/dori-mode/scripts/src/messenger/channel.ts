/**
 * One shape for every messenger's room: who wrote what where, the one line the pane is handed, and the way an answer
 * goes back. A messenger's receiving program stays its own (its socket, its poll, its launchd job), so one going down
 * leaves the others running; what they share is only this: naming a message for the pane, and putting an answer back
 * in the room it came from, and nowhere else.
 */
export type Platform = "telegram" | "discord" | "slack" | "doritalk";

/** Where an answer goes: the room, the message it answers, and the thread or topic that keeps it beside the question. */
export type RoomTarget = {
  readonly platform: Platform;
  readonly room: string;
  readonly messageId: string;
  readonly thread?: string;
};

/** A room message: the target above plus who said it and what it said. */
export type RoomMessage = RoomTarget & {
  readonly author: string;
  readonly text: string;
  /** A reply names the post it answers, a mention names who called: the pane answers those directly. */
  readonly replyToAuthor?: string;
  readonly mentions?: readonly string[];
};

/**
 * A messenger's channel: the name its messages carry for the pane, its own limit for one message body, and the send
 * that lands a body in that room. Each platform's client is injected, so a test never touches the network.
 */
export type Channel = {
  readonly platform: Platform;
  /** The messenger's cap on one message body; absent when it takes the answer whole. */
  readonly limit?: number;
  readonly prompt: (m: RoomMessage, sessionPath: string) => string;
  /** Applied to the whole answer before it is cut, for a messenger whose room reads plain domains as text. */
  readonly format?: (text: string) => string;
  readonly post: (t: RoomTarget, part: string, first: boolean) => Promise<readonly string[]>;
};

export const CONTINUATION = "…(이어서)";

/**
 * One answer body, cut to a messenger's limit. A cut lands on a line break or a space when there is one in the last
 * quarter of the slice, so a sentence is not split mid-word; the hard cut is the fallback for text with neither.
 */
export const splitForLimit = (text: string, limit: number | undefined): string[] => {
  if (limit === undefined) return text.trim() ? [text.trim()] : [];
  const slice = limit - CONTINUATION.length;
  const out: string[] = [];
  let rest = text.trim();
  while (rest.length > limit) {
    let at = Math.max(rest.lastIndexOf("\n", slice), rest.lastIndexOf(" ", slice));
    if (at < slice * 0.75) at = slice;
    out.push(`${rest.slice(0, at).trimEnd()}${CONTINUATION}`);
    rest = rest.slice(at).trimStart();
  }
  if (rest) out.push(rest);
  return out;
};

/** Posts one answer into the room it came from; the first part replies to the message that asked. */
export const postAnswer = async (channel: Channel, target: RoomTarget, text: string): Promise<readonly string[]> => {
  const ids: string[] = [];
  const body = channel.format === undefined ? text : channel.format(text);
  for (const [index, part] of splitForLimit(body, channel.limit).entries())
    ids.push(...(await channel.post(target, part, index === 0)));
  return ids;
};

/**
 * Room text is typed into the pane, and the pane refuses a backtick or `$(` (typed into a bare shell they would run).
 * A message carrying either never reached the lane and was dropped without a word (11/23–11/25, mostly bot posts that
 * quote code). The lane only reads the text, so look-alikes keep it readable: ˋcodeˋ, $ (…).
 */
export const forPane = (text: string): string => text.replace(/`/g, "ˋ").replace(/\$\(/g, "$ (");

export type PromptParts = {
  /** The messenger's own name for the message, room and thread (`디코 수신 · 채널=c1 msg=10`). */
  readonly where: string;
  readonly m: RoomMessage;
  readonly sessionPath: string;
  /** Where the answer lands, since each messenger posts it its own way. */
  readonly answerHint: string;
};

/** `디코 수신 · 채널=c1 msg=10` — the message's name, prefixed by the messenger's own receiving label. */
export const roomWhere = (label: string, m: RoomMessage, roomLabel: string): string =>
  `${label} · ${roomLabel}=${m.room}${m.thread === undefined ? "" : ` thread=${m.thread}`} msg=${m.messageId}`;

/**
 * The pane's prompt, the same for every messenger. It is the room's own name for the message and nothing more: a line
 * that reads like a standing order ("답은 …만 쓰고") is taken as a command and repeated by a lane that answers in prose,
 * and the watchdog then sees one command run over and over.
 */
export const promptOf = (p: PromptParts): string => {
  const { m } = p;
  const body = m.text.trim()
    ? `\n본문: ${forPane(m.text.trim())}`
    : `\n원문은 위 세션기록에서 읽으세요: ${p.sessionPath}`;
  // The lane answers differently depending on how the message reached it: a reply or a mention is a direct call to
  // answer, plain room text is not. The distinction is carried here, not inferred from the text body.
  const signal = m.replyToAuthor
    ? `\n형식: 답장(${JSON.stringify(m.replyToAuthor)}의 글에 대한 답장)`
    : m.mentions?.length
      ? `\n형식: 맨션(${m.mentions.join(", ")}을 맨션)`
      : "\n형식: 방 잡담(직접 호출 아님)";
  const author = m.author.trim() ? ` [수신 | ${forPane(m.author)}]` : "";
  return (
    `${p.where}${author}${body}${forPane(signal)}\n` +
    `이 메시지에 답하면 그 답이 ${p.answerHint}. 답은 이 메시지에 대한 답 하나로만 쓰세요.`
  );
};

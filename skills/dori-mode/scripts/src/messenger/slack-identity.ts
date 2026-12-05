import { MessengerError } from "./http.ts";
import type { Slack } from "./slack.ts";

export type SlackIdentity = {
  readonly selfUserId: string;
  readonly selfBotId?: string;
  readonly selfAppId?: string;
};

type MessageIdentity = {
  readonly user?: string;
  readonly bot_id?: string;
  readonly app_id?: string;
  readonly bot_profile?: { readonly app_id?: string };
  readonly subtype?: string;
};

/** Accept people and other agents; exclude this identity and non-message events. */
export const fromOtherSlackIdentity = (m: MessageIdentity, self: SlackIdentity): boolean =>
  !!m.user &&
  m.user !== self.selfUserId &&
  (m.subtype === undefined || ["bot_message", "thread_broadcast", "file_share", "me_message"].includes(m.subtype)) &&
  !(self.selfBotId && m.bot_id === self.selfBotId) &&
  !(self.selfAppId && (m.app_id === self.selfAppId || m.bot_profile?.app_id === self.selfAppId));

/**
 * The owner's Slack id, or a refusal. A Slack user id is `U…`, a workspace `W…`; whitespace from a copied `.env` line is
 * trimmed rather than silently dropping every message.
 *
 * `refuseAll` is the fail-closed half. Returning `{}` for a malformed id used to open the gate instead of closing it —
 * `ownerId === undefined` means "no filter", so a typo handed every member's message to an agent that holds tools while
 * the warning claimed the opposite. A receiver that keeps running but takes nothing lets the operator paste the id in
 * later and start working without a restart, and until then it is inert; Telegram's receiver instead dies at startup,
 * which is that receiver's older contract. The value is never echoed: a mispasted token would land in the lead pane's
 * transcript.
 */
export type OwnerGate = { readonly ownerId?: string; readonly refuseAll?: true };

export const ownerFrom = (raw: string | undefined): OwnerGate => {
  const id = raw?.trim() ?? "";
  if (id === "") {
    console.log(
      "WARN DORI_SLACK_OWNER_ID is not set: refusing every Slack message (set it to your U… id to receive them)".slice(
        0,
        300,
      ),
    );
    return { refuseAll: true };
  }
  if (!/^[UW][A-Z0-9]+$/.test(id)) {
    console.log(
      `WARN DORI_SLACK_OWNER_ID does not look like a Slack id (U… / W…): refusing every message (value not shown, ${id.length} chars)`.slice(
        0,
        300,
      ),
    );
    return { refuseAll: true };
  }
  return { ownerId: id };
};

/** auth.test identifies the bot; bots.info optionally adds self-app exclusion. */
export const slackIdentity = async (slack: Slack, warn: (message: string) => void): Promise<SlackIdentity> => {
  const auth = await slack.call("auth.test", {});
  const selfUserId = auth["user_id"];
  if (typeof selfUserId !== "string" || !selfUserId) throw new MessengerError("slack auth.test: no user_id", 200);
  const selfBotId = auth["bot_id"];
  if (typeof selfBotId !== "string" || !selfBotId) return { selfUserId };
  let info: Record<string, unknown>;
  try {
    info = await slack.call("bots.info", { bot: selfBotId });
  } catch (e) {
    if (!(e instanceof MessengerError) || e.code !== "missing_scope") throw e;
    warn("slack bots.info: users:read missing; continuing with self user and bot exclusion, without app ID exclusion");
    return { selfUserId, selfBotId };
  }
  const bot = info["bot"];
  if (typeof bot !== "object" || bot === null || !("app_id" in bot) || typeof bot.app_id !== "string" || !bot.app_id)
    throw new MessengerError("slack bots.info: no app_id", 200);
  return { selfUserId, selfBotId, selfAppId: bot.app_id };
};

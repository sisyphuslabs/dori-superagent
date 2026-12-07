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
 * Slack ids, by what can be the owner. A member id matches `^[UW][A-Z0-9]+$`: `U`, or `W` on Enterprise Grid where the same
 * person is one member across the organisation. That shape accepts ids without a digit (`USLACKBOT` is real) while still
 * rejecting a pasted placeholder — `U-REPLACE-ME`, `U0ABC DEF`, the first line of a two-line paste — which would otherwise
 * start a receiver that silently takes nothing.
 *
 * Every other Slack object id is refused at startup instead of taking the quiet `refuse` path, because each one looks like a
 * valid id and matches no message: `A` app, `B` bot (its post carries `bot_id`, so `slack-pass` drops it before the owner
 * compare), `C` channel, `D` DM, `G` group DM, `S` user group, `T` workspace/team, `E` enterprise.
 *
 * A member id that names a bot account (`USLACKBOT`) is accepted — Slack really does issue it — but the receiver filters bot
 * posts before the owner compare, so an owner set to it receives nothing. That is the bot filter's contract, not this
 * check's; the docs say so out loud.
 *
 * The digit in `slackObjectIdShape` decides the *new* refusals only: it keeps an uppercased word (`OWNER`) on the older
 * warn-and-run path instead of a startup refusal it does not deserve.
 */
const ownerIdShape = /^[UW][A-Z0-9]+$/;
const slackObjectIdShape = /^[A-Z][A-Z0-9]*\d[A-Z0-9]*$/;
const neverSenderPrefixes: ReadonlySet<string> = new Set(["A", "B", "C", "D", "E", "G", "S", "T"]);

/** Slack's own bot account. Its id matches the owner shape, but every post it writes carries `bot_id` and is dropped before
 * the owner comparison, so an owner set to it would receive nothing — worth recognising by name rather than starting quiet. */
const KNOWN_BOT_ACCOUNT_IDS: ReadonlySet<string> = new Set(["USLACKBOT"]);

/** The ids a good `DORI_SLACK_OWNER_ID` looks like, named once so the warnings and the refusal cannot disagree. */
const OWNER_ID_HINT = "U… id, or W… on Enterprise Grid";

/**
 * Why this id can never be the owner, said once at startup. It is a Slack object id of a kind no message carries as its
 * sender — app, bot, channel, DM, group DM, user group, workspace, enterprise — so the gate would hold back every message and
 * the room would stop answering with no visible cause. Refusing to start is louder than a warning that can scroll past, and
 * it cannot be mistaken for a receiver that is simply quiet.
 */
export const ownerIdRefusal = (prefix: string): string =>
  `DORI_SLACK_OWNER_ID starts with ${prefix}: that is not a member id. Set it to your own ${OWNER_ID_HINT} — ${prefix}… ids never match a message from a person, so the receiver refuses to start`.slice(
    0,
    300,
  );

/**
 * The owner's Slack member id, or a refusal. A member id starts `U`, or `W` on Enterprise Grid; whitespace from a copied `.env`
 * line is trimmed rather than silently dropping every message.
 *
 * Two refusals, told apart by the tag. An id under a prefix that can never match a person's message (`A…` app, `B…` bot,
 * `T…` workspace/team, `E…` enterprise) is tagged `not-user-id` so the caller refuses to start: accepting it would run a
 * receiver that matches nobody, which is the silent failure this type exists to prevent. Anything else (a pasted token, a
 * placeholder such as `OWNER`) is tagged `refuse`: one warning, receiver keeps running, takes nothing, and the value is never
 * echoed — a mistyped token must not reach the lead pane's transcript, and the operator can paste the right id in and restart.
 * `refuse.why` records which case it was, so a caller or a test can tell a blank variable from a malformed one; the warning
 * itself is printed inside `ownerFrom`, not by whoever reads the gate.
 *
 * The gate is a union rather than a bag of optional flags so a caller cannot read `ownerId` and miss the refusal: every
 * consumer has to name the case it handles.
 */
export type OwnerGate =
  | { readonly kind: "owner"; readonly ownerId: string }
  | { readonly kind: "refuse"; readonly why: "unset" | "malformed" }
  | { readonly kind: "not-user-id"; readonly prefix: string };

export const ownerFrom = (raw: string | undefined): OwnerGate => {
  const id = raw?.trim() ?? "";
  const prefix = id.charAt(0);
  // The original rule (`^[UW][A-Z0-9]+$`): any member id, with or without a digit; a placeholder falls through to the warning.
  if (ownerIdShape.test(id) && KNOWN_BOT_ACCOUNT_IDS.has(id.toUpperCase())) {
    // Accepted as an id, but it can never receive: say so instead of starting a receiver that answers nobody.
    console.log(
      `WARN DORI_SLACK_OWNER_ID names a bot account (${id}): its posts are filtered before the owner comparison, so it receives nothing — use your own ${OWNER_ID_HINT}`.slice(
        0,
        300,
      ),
    );
    return { kind: "owner", ownerId: id };
  }
  if (ownerIdShape.test(id)) return { kind: "owner", ownerId: id };
  // A Slack object id under a prefix that never reaches the owner compare from a person: the caller refuses to start.
  if (slackObjectIdShape.test(id) && neverSenderPrefixes.has(prefix)) return { kind: "not-user-id", prefix };
  // Everything left takes the older fail-closed path; the warning is chosen here so callers need no copy of it.
  const why = id === "" ? "unset" : "malformed";
  console.log(
    (why === "unset"
      ? `WARN DORI_SLACK_OWNER_ID is not set: refusing every Slack message (set it to your ${OWNER_ID_HINT} to receive them)`
      : `WARN DORI_SLACK_OWNER_ID does not look like a Slack user id (${OWNER_ID_HINT}): refusing every message (value not shown, ${id.length} chars)`
    ).slice(0, 300),
  );
  return { kind: "refuse", why };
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

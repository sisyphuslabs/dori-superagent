/**
 * Only the owner's messages are requests. Slack hands the receiver everyone's messages — other people in the channel,
 * other agents' bots, and its own echo — so the identity gate is what keeps the pane answering a stranger.
 */
import { expect, test } from "bun:test";

import { fromOtherSlackIdentity } from "../src/messenger/slack-identity.ts";

const SELF = { selfUserId: "U_DORI", selfBotId: "B_DORI", selfAppId: "A_DORI" };
const owner = { user: "U_OWNER" };

test("a plain message from another person is taken", () => {
  expect(fromOtherSlackIdentity(owner, SELF)).toBe(true);
});

test("a bot_message from another agent is taken, so its words can be read", () => {
  expect(fromOtherSlackIdentity({ user: "U_KUMA", bot_id: "B_KUMA", subtype: "bot_message" }, SELF)).toBe(true);
});

test("the receiver's own user, bot and app are excluded, whatever the spelling", () => {
  expect(fromOtherSlackIdentity({ user: "U_DORI" }, SELF)).toBe(false);
  expect(fromOtherSlackIdentity({ user: "U_X", bot_id: "B_DORI" }, SELF)).toBe(false);
  expect(fromOtherSlackIdentity({ user: "U_X", app_id: "A_DORI" }, SELF)).toBe(false);
  expect(fromOtherSlackIdentity({ user: "U_X", bot_profile: { app_id: "A_DORI" } }, SELF)).toBe(false);
});

test("an event with no user, or a non-message subtype, is not a message to answer", () => {
  expect(fromOtherSlackIdentity({}, SELF)).toBe(false);
  expect(fromOtherSlackIdentity({ user: "U_OWNER", subtype: "channel_join" }, SELF)).toBe(false);
});

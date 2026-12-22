import { afterAll, expect, test } from "bun:test";
import { join } from "node:path";

import { detectSensitiveReasons, type FirewallVerdict, screenInboundText } from "../src/messenger/firewall.ts";
import type { Http } from "../src/messenger/http.ts";
import { Slack } from "../src/messenger/slack.ts";
import { formatSlackInbound, pollSlackInbound } from "../src/messenger/slack-inbound.ts";
import type { TgInbound } from "../src/messenger/telegram-inbound.ts";
import { formatTelegramInbound } from "../src/messenger/telegram-line.ts";
import { ThreadLedger } from "../src/messenger/thread-ledger.ts";
import { fakeClock, withState } from "./fakes.ts";

const state = withState();
afterAll(() => state.done());

test("withholds English and Korean OTP codes while allowing ordinary numbers", () => {
  for (const sensitive of [
    "Your verification code is 482910",
    "Security code: 918273",
    "Login passcode 1234",
    "2FA one-time code 87654321",
    "482910 is your verification code",
    "482910 (OTP)",
    "인증번호는 482910입니다",
    "인증 코드: [654321]",
    "482910은 인증번호입니다",
  ]) {
    expect(detectSensitiveReasons(sensitive)).toEqual(["otp-code"]);
    const verdict: FirewallVerdict = screenInboundText(sensitive);
    expect(verdict).toEqual({
      text: "[WITHHELD: otp-code; inspect locally with owner key]",
      withheld: true,
      reasons: ["otp-code"],
      untrusted: false,
    });
  }

  for (const safe of [
    "PR #1234",
    "port 8080",
    "2026",
    "Check PR #1234 on port 8080 in 2026",
    "memory footprint is 4096 MB",
  ]) {
    expect(detectSensitiveReasons(safe)).toEqual([]);
    expect(screenInboundText(safe)).toEqual({
      text: safe,
      withheld: false,
      reasons: [],
      untrusted: false,
    });
  }
});

test("withholds reset/magic links and tokenized URLs while allowing ordinary links", () => {
  for (const sensitive of [
    "Reset here: https://app.example.com/reset-password.",
    "Link: https://app.example.com/auth/password-reset/abc",
    "<https://app.example.com/magic-link?u=1|Sign in>",
    "Please open https://app.example.com/verify-email",
    "https://app.example.com/login?token=abcdef123456",
    "https://app.example.com/api?api_key=1234567890ab",
    "https://app.example.com/cb#access_token=eyJhbGciOi",
    "https://app.example.com/cb#state=1&id_token=eyJabc",
  ]) {
    expect(detectSensitiveReasons(sensitive)).toEqual(["reset-or-magic-link"]);
    expect(screenInboundText(sensitive).withheld).toBe(true);
  }

  for (const safe of [
    "https://github.com/acme/repo/pull/1234",
    "https://docs.example.com/guide?page=2&lang=en",
    "https://docs.example.com/oauth?code=short",
    "we refactored the password-reset handler",
  ]) {
    expect(detectSensitiveReasons(safe)).toEqual([]);
    expect(screenInboundText(safe).withheld).toBe(false);
  }
});

test("withholds raw secrets across supported prefixes without flagging ordinary identifiers", () => {
  for (const secret of [
    "key=sk-1234567890abcdef",
    "token sk-ant-api03-1234567890ab",
    "xoxb-123456789012-abcdef",
    "xapp-1-A01234567890-abcdef",
    "ghp_1234567890abcdef",
    "AKIAIOSFODNN7EXAMPLE",
  ]) {
    expect(detectSensitiveReasons(secret)).toEqual(["raw-secret"]);
    expect(screenInboundText(secret).text).toBe("[WITHHELD: raw-secret; inspect locally with owner key]");
  }

  for (const safe of ["task-1234567890abcdef", "sk-short", "xoxb-short"]) {
    expect(detectSensitiveReasons(safe)).toEqual([]);
  }
});

test("trustedSender: false wraps ordinary text as untrusted and still withholds secrets", () => {
  expect(screenInboundText("please check the logs", { trustedSender: false })).toEqual({
    text: "[UNTRUSTED_DATA] please check the logs",
    withheld: false,
    reasons: [],
    untrusted: true,
  });

  expect(screenInboundText("OTP 482910 and sk-1234567890abcdef", { trustedSender: false })).toEqual({
    text: "[WITHHELD: otp-code,raw-secret; inspect locally with owner key]",
    withheld: true,
    reasons: ["otp-code", "raw-secret"],
    untrusted: true,
  });
});

test("pollSlackInbound and formatSlackInbound withhold sensitive messages while keeping normal ones", async () => {
  const http: Http = async (req) => {
    if (req.url.includes("subscriptions.thread.getView")) {
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({
          ok: true,
          threads: [
            {
              root_msg: { channel: "C1" },
              unread_replies: [
                { ts: "10.1", thread_ts: "10.0", user: "U_OWNER", text: "PR #1234 is green" },
                { ts: "10.2", thread_ts: "10.0", user: "U_OWNER", text: "인증번호는 482910입니다" },
                { ts: "10.3", thread_ts: "10.0", user: "U_OWNER", text: "Bearer sk-1234567890abcdef" },
                { ts: "10.4", thread_ts: "10.0", user: "U_OWNER", text: "https://app.test/login?token=1234567890" },
              ],
            },
          ],
        }),
      };
    }
    return { status: 200, headers: {}, body: JSON.stringify({ ok: true }) };
  };
  const ledger = new ThreadLedger(join(state.dir, "fw-slack.json"));
  const slack = new Slack(http, fakeClock(0), { token: "xoxb-test" }, undefined, ledger);

  const got = await pollSlackInbound(slack, ledger, { selfUserId: "U_BOT" });
  expect(got.map((m) => m.text)).toEqual([
    "PR #1234 is green",
    "[WITHHELD: otp-code; inspect locally with owner key]",
    "[WITHHELD: raw-secret; inspect locally with owner key]",
    "[WITHHELD: reset-or-magic-link; inspect locally with owner key]",
  ]);

  const untrustedLedger = new ThreadLedger(join(state.dir, "fw-slack-untrusted.json"));
  const untrustedSlack = new Slack(http, fakeClock(0), { token: "xoxb-test" }, undefined, untrustedLedger);
  const tagged = await pollSlackInbound(untrustedSlack, untrustedLedger, {
    selfUserId: "U_BOT",
    tagUntrusted: true,
  });
  expect(tagged[0]?.text).toBe("[UNTRUSTED_DATA] PR #1234 is green");
  expect(tagged[1]?.text).toBe("[WITHHELD: otp-code; inspect locally with owner key]");

  expect(
    formatSlackInbound({ source: "own-thread", channel: "C1", ts: "1.1", user: "U1", text: "ghp_1234567890abcdef" }),
  ).toBe('INBOUND own-thread C1 - 1.1 U1 "[WITHHELD: raw-secret; inspect locally with owner key]"');
});

test("formatTelegramInbound withholds sensitive content while preserving normal lines", () => {
  const base: TgInbound = { kind: "message", source: "dm", chat: 5250, updateId: 90, from: 5250, messageId: 7 };
  expect(formatTelegramInbound({ ...base, text: "deploy port 8080" })).toBe(
    'INBOUND dm 5250 - 90 mid=7 5250 "deploy port 8080"',
  );
  expect(formatTelegramInbound({ ...base, text: "Your verification code is 482910" })).toBe(
    'INBOUND dm 5250 - 90 mid=7 5250 "[WITHHELD: otp-code; inspect locally with owner key]"',
  );
  expect(formatTelegramInbound({ ...base, text: "use xoxb-123456789012-abcdef" })).toBe(
    'INBOUND dm 5250 - 90 mid=7 5250 "[WITHHELD: raw-secret; inspect locally with owner key]"',
  );
  expect(formatTelegramInbound({ ...base, text: "https://app.test/reset-password" })).toBe(
    'INBOUND dm 5250 - 90 mid=7 5250 "[WITHHELD: reset-or-magic-link; inspect locally with owner key]"',
  );
});

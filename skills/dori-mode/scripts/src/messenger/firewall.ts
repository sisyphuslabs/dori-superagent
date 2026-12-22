/**
 * Inbound text firewall for messenger payloads: withholds OTP codes, tokenized reset/magic links,
 * and raw API secrets before text enters the agent transcript, and marks untrusted senders.
 */

export type FirewallVerdict = {
  readonly text: string;
  readonly withheld: boolean;
  readonly reasons: readonly string[];
  readonly untrusted: boolean;
};

const OTP_FORWARD_KW = "(?:\\b(?:verification|security|login|one-time|2fa|otp|passcode)\\b|인증번호|인증\\s*코드)";
const OTP_REVERSE_KW =
  "(?:\\b(?:verification|otp|one-time|passcode|2fa|login\\s+code|security\\s+code)\\b|인증번호|인증\\s*코드)";
const OTP_REVERSE_BRIDGE = "(?:[^a-z0-9\\n]{0,20}|\\s+is\\s+(?:your|the)\\s+(?:[a-z]{1,20}\\s+)?)";

const OTP_PATTERNS: readonly RegExp[] = [
  new RegExp(`${OTP_FORWARD_KW}[^0-9\\n]{0,24}\\b\\d{4,8}\\b`, "i"),
  new RegExp(`\\b\\d{4,8}\\b${OTP_REVERSE_BRIDGE}${OTP_REVERSE_KW}`, "i"),
];

const URL_RE = /https?:\/\/[^\s<>|"')]+/gi;

const SENSITIVE_URL_PATTERNS: readonly RegExp[] = [
  /\/(?:reset-password|password-reset|magic-link|verify-email)(?:[/?#]|$)/i,
  /[?&](?:token|code|access_token|id_token|api_key|sig|secret|auth)=[^&\s#]{8,}/i,
  /#(?:[^#\s]*&)?(?:access_token|id_token)=/i,
];

const RAW_SECRET_PATTERNS: readonly RegExp[] = [
  /(?<![A-Za-z0-9-])sk-ant-[A-Za-z0-9_-]{12,}/,
  /(?<![A-Za-z0-9-])sk-[A-Za-z0-9_-]{16,}/,
  /(?<![A-Za-z0-9-])xox[baprs]-[A-Za-z0-9-]{12,}/,
  /(?<![A-Za-z0-9-])xapp-[A-Za-z0-9-]{12,}/,
  /(?<![A-Za-z0-9-])gh[pousr]_[A-Za-z0-9]{16,}/,
  /(?<![A-Za-z0-9-])AKIA[0-9A-Z]{16}\b/,
];

const hasSensitiveUrl = (text: string): boolean => {
  const urls = text.match(URL_RE);
  if (!urls) return false;
  return urls.some((raw) => {
    const cleaned = raw.replace(/[.,;:!?]+$/, "");
    return SENSITIVE_URL_PATTERNS.some((pattern) => pattern.test(cleaned));
  });
};

export const detectSensitiveReasons = (text: string): string[] => {
  const reasons: string[] = [];
  if (OTP_PATTERNS.some((pattern) => pattern.test(text))) reasons.push("otp-code");
  if (hasSensitiveUrl(text)) reasons.push("reset-or-magic-link");
  if (RAW_SECRET_PATTERNS.some((pattern) => pattern.test(text))) reasons.push("raw-secret");
  return reasons;
};

export const screenInboundText = (
  text: string,
  opts?: { readonly trustedSender?: boolean | undefined },
): FirewallVerdict => {
  const reasons = detectSensitiveReasons(text);
  const untrusted = opts?.trustedSender === false;
  if (reasons.length > 0) {
    return {
      text: `[WITHHELD: ${reasons.join(",")}; inspect locally with owner key]`,
      withheld: true,
      reasons,
      untrusted,
    };
  }
  if (untrusted) {
    return {
      text: `[UNTRUSTED_DATA] ${text}`,
      withheld: false,
      reasons: [],
      untrusted: true,
    };
  }
  return { text, withheld: false, reasons: [], untrusted: false };
};

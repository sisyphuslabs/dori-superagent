/** dori sms latest [--since T] [--from S] [--wait] [--wait-min N]: 도리톡 대문에 온 인증문자 중 가장 최근 것(맥손의 인증번호 칸). */
import { type Command, die } from "./cli-context.ts";
import { hasCode, parseSince, type SmsFetch, smsFetchOf, smsLine, waitMinutes, waitSms } from "./sms.ts";

export type SmsArgs = {
  readonly since?: string;
  readonly from?: string;
  readonly wait: boolean;
  readonly waitMin?: string;
};

/** What `dori sms latest` prints and exits with; a bad --since / --wait-min or a key/door failure throws. */
export const smsLatest = async (
  a: SmsArgs,
  fetchSms: SmsFetch,
  o: { readonly sleep?: (ms: number) => Promise<void>; readonly now?: number } = {},
): Promise<{ readonly exit: number; readonly out: string; readonly err?: string }> => {
  const since = parseSince(a.since, o.now);
  const waitMs = a.wait ? waitMinutes(a.waitMin) * 60_000 : 0;
  const hit = await waitSms(
    fetchSms,
    { since, ...(a.from ? { from: a.from } : {}) },
    {
      waitMs,
      accept: hasCode,
      ...(o.sleep ? { sleep: o.sleep } : {}),
    },
  );
  return hasCode(hit) && hit ? { exit: 0, out: JSON.stringify(hit), err: smsLine(hit) } : { exit: 1, out: "SMS_NONE" };
};

const sms: Command = async ({ positionals, opt, values }) => {
  if ((positionals[0] ?? "latest") !== "latest") die("dori sms latest [--since T] [--from S] [--wait] [--wait-min N]");
  const since = opt("since");
  const from = opt("from");
  const waitMin = opt("wait-min");
  const r = await smsLatest(
    {
      wait: values["wait"] === true,
      ...(since ? { since } : {}),
      ...(from ? { from } : {}),
      ...(waitMin !== undefined ? { waitMin } : {}),
    },
    smsFetchOf(),
  ).catch((e: unknown) => die(e instanceof Error ? e.message : String(e)));
  console.log(r.out);
  if (r.err) console.error(r.err);
  process.exitCode = r.exit;
};

export const smsCommands: Readonly<Record<string, Command>> = { sms };

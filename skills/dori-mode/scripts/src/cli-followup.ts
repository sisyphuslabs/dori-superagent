import { type Cli, type Command, die } from "./cli-context.ts";
import type { deliver } from "./cli-memory.ts";
import { Followup, followups } from "./followups.ts";
import { fetchHttp, guardText, type Http, MessengerError } from "./messenger/http.ts";

// Once an HTTP request may have reached the messenger, even a 5xx is not permission to post it again.
const once: Http = async (request) => {
  const response = await fetchHttp(request);
  if (response.status >= 300) throw new MessengerError("followup not confirmed", response.status);
  return response;
};

type Send = (cli: Cli, submit: typeof deliver, http: Http) => Promise<void>;

export const followup =
  (send: Send): Command =>
  async (cli) => {
    const [op, id, platform] = cli.positionals;
    const root = cli.config.stateDir;
    const clock = cli.deps.clock;
    const flags = Object.keys(cli.values);
    if (id !== undefined && !/^[0-9a-f]{8}$/.test(id)) die("expected a worklog id");
    if (op === "list") {
      if (flags.length || cli.positionals.length > 2) die("followup list takes only an optional item id");
      const items = followups(root, clock, id);
      console.log(JSON.stringify(items));
      if ((id && !items.length) || items.some((x) => !["armed", "sent", "cancelled", "reviewed"].includes(x.state)))
        process.exitCode = 1;
      return;
    }
    if (!id) return die("followup needs a worklog id");
    if (op === "cancel" || op === "resolve") {
      if (flags.length || cli.positionals.length !== 2) die("expected one followup item id");
      using timer = new Followup(root, id, clock);
      if (op === "cancel") timer.cancel();
      else timer.resolve();
      console.log(op === "cancel" ? "FOLLOWUP_CANCELLED" : "FOLLOWUP_REVIEWED", id);
      return;
    }
    if ((op !== "timer" && op !== "send") || cli.positionals.length !== 3 || !platform)
      return die("followup needs timer or send, an item id and a platform");
    const allowed = ["to", "thread", "text", ...(op === "timer" ? ["seconds"] : [])];
    if (flags.some((f) => !allowed.includes(f))) die("unexpected followup option");
    const seconds = op === "timer" ? cli.need("seconds") : undefined;
    if (
      seconds !== undefined &&
      (!/^[1-9]\d*$/.test(seconds) || !Number.isFinite(new Date(clock.now() + Number(seconds) * 1000).getTime()))
    )
      die("--seconds must give a valid deadline in positive whole seconds");
    const to = cli.need("to");
    const thread = cli.values["thread"] === undefined ? "" : cli.need("thread");
    if (!/^[\w-]+$/.test(to) || (thread && !/^\d+(?:\.\d+)?$/.test(thread))) die("invalid followup destination");
    if (platform === "discord" && (!/^[1-9]\d*$/.test(to) || (thread && !/^[1-9]\d*$/.test(thread))))
      die("followup needs Discord channel and thread IDs");
    const source = platform + ":" + to + (thread ? "/" + thread : "");
    const text = guardText(cli.need("text"));
    await send(
      { ...cli, key: platform },
      async (_, post) => {
        using timer = new Followup(root, id, clock);
        const owner =
          seconds !== undefined
            ? await timer.wait(source, text, Number(seconds), (due) => console.log("FOLLOWUP_ARMED", id, due))
            : undefined;
        if (owner === null) return;
        const receipt = await timer.post(source, owner, post);
        if (receipt) console.log("SENT", receipt);
      },
      once,
    );
  };

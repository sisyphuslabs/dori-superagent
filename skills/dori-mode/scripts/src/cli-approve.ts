/**
 * dori approve iphone --kind K --target T [--shot PNG]: the iPhone hand's AGENT_IPHONE_APPROVE_CMD. Exits 0 only when
 * the owner pressed 진행 in 도리방; 버리기, ten minutes, 멈춰, no 도리방 bot and every error exit 1. The kind and target
 * may also come as the two words after `iphone` (the hand appends them to the command it is given).
 */
import { rmSync } from "node:fs";
import { type Command, die } from "./cli-context.ts";
import { dorichatBot } from "./dorichat-bot.ts";
import { askIphone, ownShot } from "./iphone-approve.ts";

const USAGE = "dori approve iphone --kind K --target T [--shot PNG]  |  dori approve iphone K T";

const approve: Command = async ({ config, positionals, opt }) => {
  const [what, k, t] = positionals;
  const shot = opt("shot");
  const kind = opt("kind") || k;
  const target = opt("target") || t;
  // askIphone's own failures come back as a rejected promise (caught below); this is the one call outside it.
  const bot = (() => {
    try {
      return dorichatBot(config);
    } catch (e) {
      console.log(`IPHONE_APPROVE_ERROR ${String(e).slice(0, 200)}`);
      return undefined;
    }
  })();
  const chatId = bot?.cfg.chatId;
  // Either the flags or the two words after `iphone`, never a mix or extra words (a stray flag's value lands here).
  const words = opt("kind") || opt("target") ? 1 : 3;
  if (what !== "iphone" || !kind || !target || positionals.length > words || !bot || !chatId) {
    if (shot && ownShot(shot)) rmSync(shot, { force: true });
    return die(
      bot && chatId ? `IPHONE_REFUSED ${USAGE}` : "IPHONE_REFUSED no 도리방 bot (dorichat.tokenFile / chatId)",
    );
  }
  // A signal is a no at once: the hold is taken back first (a press after it finds nothing), then the process ends.
  let drop: (() => void) | undefined;
  const onSignal = () => {
    drop?.();
    console.log("IPHONE_APPROVE_SIGNAL IPHONE_REFUSED");
    process.exit(1);
  };
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);
  const ok = await askIphone(
    config,
    { kind, target, ...(shot ? { shot } : {}) },
    {
      say: async (text, markup) =>
        (
          await bot.tg.call<{ message_id: number }>("sendMessage", {
            chat_id: chatId,
            text,
            ...(markup ? { reply_markup: markup } : {}),
          })
        ).message_id,
      photo: async (bytes, filename, caption) => void (await bot.tg.sendPhoto({ chatId }, bytes, filename, caption)),
      clear: (messageId) => bot.tg.clearMarkup({ chatId }, messageId),
      onHold: (f) => {
        drop = f;
      },
    },
  ).catch((e: unknown) => {
    console.log(`IPHONE_APPROVE_ERROR ${String(e).slice(0, 200)}`);
    return false;
  });
  console.log(ok ? "IPHONE_APPROVED" : "IPHONE_REFUSED");
  // A 도리방 call left hanging past its deadline must not keep the process (and the hand) waiting.
  process.exit(ok ? 0 : 1);
};

export const approveCommands: Readonly<Record<string, Command>> = { approve };

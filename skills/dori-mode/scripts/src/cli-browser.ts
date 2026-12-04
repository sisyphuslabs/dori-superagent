/** dori browser serve | <op> [--url U] [--ref R] [--text T] [--submit] [--tab N]: 도리 손, the Safari hand (browser-bridge.ts). */
import { type Command, die } from "./cli-context.ts";
import { BRIDGE_PORT, type BrowserOp, bridgeToken, makeBridge, sendCmd } from "./browser-bridge.ts";

const OPS: readonly BrowserOp[] = [
  "tabs",
  "open",
  "go",
  "snapshot",
  "text",
  "click",
  "type",
  "scroll",
  "back",
  "focus",
  "focusLogin",
];

const browser: Command = async ({ positionals, opt, values, config }) => {
  const sub = positionals[0] ?? die(`browser serve | ${OPS.join(" | ")}`);
  if (sub === "serve") {
    const bridge = makeBridge(bridgeToken(config), bridgeToken(config, "browser-hand"));
    Bun.serve({ hostname: "127.0.0.1", port: BRIDGE_PORT, idleTimeout: 60, fetch: bridge.fetch });
    console.log(`BROWSER_BRIDGE 127.0.0.1:${BRIDGE_PORT}`);
    return new Promise<void>(() => {});
  }
  if (!OPS.includes(sub as BrowserOp)) die(`unknown browser op ${sub}`);
  const args: Record<string, unknown> = {};
  for (const k of ["url", "ref", "text"]) if (opt(k) !== undefined) args[k] = opt(k);
  if (values["submit"] === true) args["submit"] = true;
  if (opt("tab") !== undefined) args["tabId"] = Number(opt("tab"));
  const r = await sendCmd(config, { op: sub as BrowserOp, args }).catch((e: unknown) => ({
    ok: false,
    error: `bridge down: ${e instanceof Error ? e.message : String(e)} (run: dori-skill browser serve)`,
  }));
  console.log(JSON.stringify(r, null, 1));
  if (!r.ok) process.exitCode = 1;
};

export const browserCommands: Readonly<Record<string, Command>> = { browser };

/**
 * dori connect <서비스> | dori connect list: 도리방 버튼 하나로 원격 MCP 를 붙인다.
 *
 * 1) mcp.json 에 서버를 넣고 2) omo 에 /mcp auth-start 를 보내 3) 승인 주소를 도리방 [연결] 버튼으로 올린다.
 * 지브가 폰이든 맥이든 그 버튼을 누르면 서비스 로그인 → 도리톡 Worker 콜백으로 돌아오고,
 * 4) 이 명령이 콜백을 한 번 가져가 /mcp auth-complete 로 넘긴 뒤 5) 재연결해 도구가 올라왔는지 확인해 방에 알린다.
 */
import { type Command, die } from "./cli-context.ts";
import { dorichatBot } from "./dorichat-bot.ts";
import {
  type Take,
  connectionSummary,
  isMcpFailure,
  mcpConfigPath,
  readMcpConfig,
  redirectUrlFrom,
  stateOf,
  surfaceOf,
  takeCallback,
  withServer,
  writeMcpConfig,
} from "./mcp-connect.ts";
import { type CatalogEntry, catalogEntry, catalogLines } from "./mcp-catalog.ts";
import { omoAgentDir, omoEnvironment, spawnOmoRpc } from "./mcp-omo.ts";
import { type RpcSession, openRpcSession, waitForAuthorizeUrl } from "./mcp-rpc.ts";
import { HUB_KEYCHAIN, hubKey, keychainRun } from "./sms.ts";

const POLL_MS = 3_000;
const AGENT_DIR = omoAgentDir();

const waitForCallback = async (state: string, key: string, timeoutMs: number): Promise<Take> => {
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline; await Bun.sleep(POLL_MS)) {
    const take = await takeCallback(state, key);
    if (take.found) return take;
  }
  return { found: false };
};

const surfaceNow = async (session: RpcSession, id: string) =>
  session
    .request({ type: "get_loaded_surfaces" }, 30_000)
    .then((event) => (event === undefined ? undefined : surfaceOf(event, id)));

const awaitTools = async (session: RpcSession, id: string, timeoutMs: number) => {
  let surface = await surfaceNow(session, id);
  for (const deadline = Date.now() + timeoutMs; (surface?.toolCount ?? 0) === 0 && Date.now() < deadline; ) {
    await Bun.sleep(POLL_MS);
    surface = await surfaceNow(session, id);
  }
  return surface;
};

const entryFor = (wanted: string, url: string | undefined): CatalogEntry => {
  const known = catalogEntry(wanted);
  if (known) return known;
  if (url) return { id: wanted.toLowerCase(), name: wanted, category: "직접", description: url, url };
  return die(`unknown service ${wanted} (dori connect list, or give --url)`);
};

const required = <T>(value: T | undefined, message: string): T => (value === undefined ? die(message) : value);

const waitForAuthorization = async (
  session: RpcSession,
  entry: CatalogEntry,
  room: number | undefined,
  send: (text: string, markup?: unknown) => Promise<unknown>,
): Promise<string> => {
  const started = await session.prompt(`/mcp auth-start ${entry.id}`, 120_000);
  const authorizeUrl = required(
    await waitForAuthorizeUrl(session),
    `auth-start failed: ${started.text || session.stderrTail() || "no authorize URL"}`,
  );
  console.log(`AUTHORIZE ${authorizeUrl.split("?")[0]}`);
  if (room === undefined) console.log(`URL ${authorizeUrl}`);
  if (room !== undefined) {
    await send(
      `${entry.name} 연결 — 아래 버튼을 누르고 ${entry.name} 로그인·허용만 해 주세요. 폰에서도 맥에서도 됩니다.`,
      {
        inline_keyboard: [[{ text: `${entry.name} 연결`, url: authorizeUrl }]],
      },
    );
    console.log("BUTTON_SENT");
  }
  return authorizeUrl;
};

const connect: Command = async ({ positionals, opt, values, config }) => {
  const wanted = positionals[0];
  if (!wanted || wanted === "list") {
    for (const line of catalogLines()) console.log(line);
    return;
  }
  const entry = entryFor(wanted, opt("url"));
  const path = mcpConfigPath(AGENT_DIR);
  const next = withServer(readMcpConfig(path), entry);
  writeMcpConfig(AGENT_DIR, next.config);
  console.log(next.added ? `ADDED ${entry.id}` : `UPDATED ${entry.id}`);

  const bot = dorichatBot(config);
  const room = values["no-room"] === true || bot?.cfg.chatId === undefined ? undefined : bot.cfg.chatId;
  if (room === undefined) console.log("NO_ROOM no 도리방; the authorization URL is printed instead");
  const send = (text: string, markup?: unknown): Promise<unknown> =>
    bot === undefined || room === undefined
      ? Promise.resolve()
      : bot.tg.call("sendMessage", { chat_id: room, text, ...(markup === undefined ? {} : { reply_markup: markup }) });
  const say = (text: string): Promise<unknown> => send(text);

  const session = openRpcSession({ spawn: spawnOmoRpc, env: omoEnvironment(AGENT_DIR) });
  try {
    const authorizeUrl = await waitForAuthorization(session, entry, room, send);
    const state = required(stateOf(authorizeUrl), "authorize URL has no state");
    // The hub key is needed only here, one step before the door is asked for the callback: a run that never reaches
    // this point (no room, no authorization) must not fail on a missing key (2026-12-08 review).
    const key = await hubKey(keychainRun);
    if (key === undefined) {
      // The button is already in the room: a silent exit leaves the owner tapping it forever (2026-12-08 review).
      const why = `허브 열쇠가 없어 콜백을 받을 수 없어요 (키체인 ${HUB_KEYCHAIN} 또는 DORITALK_HUB_KEY)`;
      await say(`${entry.name}: ${why}`);
      return die(`${entry.name}: ${why}`);
    }
    const waitMin = Number(opt("wait-min") ?? 10);
    // A refused hub key is told to the owner and ends the run: an uncaught throw here would leave the room waiting
    // for a button it will never see an answer to, with mcp.json already written (2026-12-08 review).
    const take = await waitForCallback(state, key, (Number.isFinite(waitMin) ? waitMin : 10) * 60_000).catch(
      async (e: unknown) => {
        await say(`${entry.name}: ${e instanceof Error ? e.message : String(e)}`);
        return die(`${entry.name}: ${e instanceof Error ? e.message : String(e)}`);
      },
    );
    const query = take.query ?? "";
    if (query === "") {
      await say(`${entry.name} 시간이 지나 연결을 마치지 못했어요. 다시 불러 주세요.`);
      die("callback wait expired");
    }
    await say(`${entry.name} 허용을 받았어요. 연결을 마무리하는 중입니다.`);

    const completed = await session.prompt(`/mcp auth-complete ${entry.id} ${redirectUrlFrom(query)}`, 120_000);
    if (!completed.ok) {
      await say(`${entry.name} 연결 실패 — ${completed.text.slice(0, 200)}`);
      die(`auth-complete failed: ${completed.text}`);
    }
    const reconnected = await session.prompt(`/mcp reconnect ${entry.id}`, 60_000);
    if (!reconnected.ok && isMcpFailure(reconnected.text)) console.log(`RECONNECT ${reconnected.text}`);

    const surface = await awaitTools(session, entry.id, 45_000);
    const summary = connectionSummary(surface);
    console.log(`RESULT ${entry.id} ${summary}`);
    await say(`${entry.name} ${summary}`);
    if ((surface?.toolCount ?? 0) === 0) process.exitCode = 1;
  } finally {
    session.close();
  }
};

export const connectCommands: Readonly<Record<string, Command>> = { connect };

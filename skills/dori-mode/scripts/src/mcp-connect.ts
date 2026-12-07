/**
 * `dori connect <서비스>` 의 몸통: mcp.json 에 서버를 넣고, omo 의 헤드리스 OAuth(`/mcp auth-start` →
 * `/mcp auth-complete`)를 한 프로세스 안에서 돌려 원격 MCP 로그인을 끝낸다.
 *
 * 두 가지는 실측으로 정해진 것이라 바꾸면 안 된다.
 * - auth-start 와 auth-complete 는 **같은 omo 프로세스**에서 불러야 한다. 프로세스를 나누면 state 가 맞지 않아
 *   "authorization state did not match" 로 끝난다(PKCE verifier 는 디스크에 남지만 state 는 메모리에만 있다).
 * - 재연결은 따로 불러야 한다. 로그인 전의 401 실패가 회로 차단기를 열어 두어, 로그인만으로는 도구가 안 올라온다.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { CatalogEntry } from "./mcp-catalog.ts";

export const CALLBACK_URL = "https://doritalk.lsh5854.workers.dev/mcp/callback";
export const TAKE_URL = "https://doritalk.lsh5854.workers.dev/mcp/callback/take";

export type Take = { readonly found: boolean; readonly query?: string };

/** One ask for the callback: the door hands it out only with the hub key, and a refused key stops the wait. */
export const takeCallback = async (
  state: string,
  key: string,
  fetcher: typeof fetch = fetch,
  takeUrl: string = TAKE_URL,
): Promise<Take> => {
  const url = new URL(takeUrl);
  url.searchParams.set("state", state);
  const res = await fetcher(url, { method: "POST", headers: { "x-hub": key } }).catch(() => undefined);
  if (res?.status === 401 || res?.status === 403)
    throw new Error(`대문 ${res.status}: 허브 열쇠가 맞지 않아 콜백을 받을 수 없어요`);
  if (!res?.ok) return { found: false };
  return (await res.json().catch(() => ({ found: false }))) as Take;
};

export type McpConfig = {
  readonly settings?: Record<string, unknown>;
  readonly mcpServers?: Record<string, unknown>;
  readonly [key: string]: unknown;
};

export const readMcpConfig = (path: string): McpConfig => {
  if (!existsSync(path)) return { mcpServers: {} };
  const text = readFileSync(path, "utf8").trim();
  if (!text) return { mcpServers: {} };
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    throw new Error(`${path} is not a JSON object`);
  return parsed as McpConfig;
};

export const mcpConfigPath = (agentDir: string): string => join(agentDir, "mcp.json");

export const withServer = (
  config: McpConfig,
  entry: CatalogEntry,
): { readonly config: McpConfig; readonly added: boolean } => {
  const servers = { ...(config.mcpServers ?? {}) };
  const added = servers[entry.id] === undefined;
  servers[entry.id] = { type: "http", url: entry.url };
  const settings = { ...(config.settings ?? {}) };
  if (settings["oauthCallbackUrl"] === undefined) settings["oauthCallbackUrl"] = CALLBACK_URL;
  return { config: { ...config, settings, mcpServers: servers }, added };
};

export const writeMcpConfig = (agentDir: string, config: McpConfig): string => {
  const path = mcpConfigPath(agentDir);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  return path;
};

export const stateOf = (authorizeUrl: string): string | undefined => {
  try {
    const state = new URL(authorizeUrl).searchParams.get("state");
    return state && /^[A-Za-z0-9_-]{8,128}$/.test(state) ? state : undefined;
  } catch {
    return undefined;
  }
};

const isHttpUrl = (line: string): boolean => /^https?:\/\//i.test(line);

export const authorizeUrlOf = (data: string): string | undefined =>
  data
    .split("\n")
    .map((line) => line.trim())
    .find(isHttpUrl);

export const redirectUrlFrom = (query: string): string => `${CALLBACK_URL}?${query}`;

export type RpcEvent = { readonly type?: string; readonly [key: string]: unknown };

export const authNoticeOf = (event: RpcEvent): string | undefined => {
  const entry = event["entry"];
  if (typeof entry !== "object" || entry === null) return undefined;
  const record = entry as { customType?: unknown; data?: unknown };
  return record.customType === "mcp-auth" && typeof record.data === "string" ? record.data : undefined;
};

export const noticeOf = (event: RpcEvent): string | undefined =>
  event["method"] === "notify" && typeof event["message"] === "string" ? (event["message"] as string) : undefined;

export const isMcpFailure = (notice: string): boolean =>
  /MCP server .*(failed|rejected|expired|did not match|not logged|error)|Unknown MCP|Invalid MCP server/i.test(notice);

export type ServerSurface = {
  readonly name: string;
  readonly toolCount: number;
  readonly status: string;
  readonly authStatus: string;
  readonly lastError?: string;
};

export const surfaceOf = (event: RpcEvent, name: string): ServerSurface | undefined => {
  const data = event["data"];
  if (typeof data !== "object" || data === null) return undefined;
  const servers = (data as { mcpServers?: unknown }).mcpServers;
  if (!Array.isArray(servers)) return undefined;
  const hit = servers.find((row): row is ServerSurface => {
    const record = row as { name?: unknown };
    return typeof record === "object" && record !== null && record.name === name;
  });
  return hit;
};

export const connectionSummary = (surface: ServerSurface | undefined): string => {
  if (!surface) return "서버 상태를 읽지 못했어요";
  if (surface.toolCount > 0) return `도구 ${surface.toolCount}개로 연결됐어요`;
  const why = surface.lastError ? ` (${surface.lastError.slice(0, 120)})` : "";
  return `아직 도구가 안 올라왔어요 — ${surface.status}/${surface.authStatus}${why}`;
};

import { expect, test } from "bun:test";

import {
  CALLBACK_URL,
  authNoticeOf,
  authorizeUrlOf,
  connectionSummary,
  isMcpFailure,
  readMcpConfig,
  redirectUrlFrom,
  stateOf,
  surfaceOf,
  takeCallback,
  withServer,
} from "../src/mcp-connect.ts";
import { catalogEntry, catalogLines } from "../src/mcp-catalog.ts";
import { omoAgentDir, omoEnvironment } from "../src/mcp-omo.ts";

const notion = catalogEntry("notion");
if (!notion) throw new Error("catalog must carry notion");

test("adding a server keeps every other entry and other settings, and fills the callback only when unset", () => {
  const before = {
    settings: { toolPrefix: "mcp" },
    mcpServers: { rea: { type: "stdio", command: "/opt/homebrew/bin/rea", args: ["--mcp"] } },
  };
  const { config, added } = withServer(before, notion);
  expect(added).toBe(true);
  expect(config.mcpServers?.["rea"]).toEqual(before.mcpServers.rea);
  expect(config.mcpServers?.["notion"]).toEqual({ type: "http", url: notion.url });
  expect(config.settings?.["toolPrefix"]).toBe("mcp");
  expect(config.settings?.["oauthCallbackUrl"]).toBe(CALLBACK_URL);
});

test("a callback URL the owner set is left alone, and re-adding does not report a new server", () => {
  const mine = {
    settings: { oauthCallbackUrl: "http://127.0.0.1:9999/cb" },
    mcpServers: { notion: { type: "http", url: "old" } },
  };
  const { config, added } = withServer(mine, notion);
  expect(added).toBe(false);
  expect(config.settings?.["oauthCallbackUrl"]).toBe("http://127.0.0.1:9999/cb");
  expect(config.mcpServers?.["notion"]).toEqual({ type: "http", url: notion.url });
});

test("a missing or empty mcp.json reads as empty, and a non-object file is refused instead of overwritten", async () => {
  const dir = `/tmp/dori-mcp-test-${crypto.randomUUID()}`;
  await Bun.write(`${dir}/absent.json`, "");
  expect(readMcpConfig(`${dir}/absent.json`)).toEqual({ mcpServers: {} });
  await Bun.write(`${dir}/array.json`, "[]\n");
  expect(() => readMcpConfig(`${dir}/array.json`)).toThrow();
});

test("the authorize URL's state is the callback key, and a URL without one is refused", () => {
  expect(stateOf("https://mcp.notion.com/authorize?response_type=code&state=FWc5IpXYRIP_YO296MEp4Q")).toBe(
    "FWc5IpXYRIP_YO296MEp4Q",
  );
  expect(stateOf("https://mcp.notion.com/authorize?response_type=code")).toBeUndefined();
  expect(stateOf("not a url")).toBeUndefined();
  expect(stateOf("https://x/authorize?state=short")).toBeUndefined();
});

test("the redirect URL handed back to auth-complete keeps code, state and iss exactly", () => {
  expect(redirectUrlFrom("code=abc&state=S1ate-_x&iss=https%3A%2F%2Fmcp.notion.com")).toBe(
    `${CALLBACK_URL}?code=abc&state=S1ate-_x&iss=https%3A%2F%2Fmcp.notion.com`,
  );
});

test("the authorize URL is taken from the mcp-auth notice, ignoring the instruction line", () => {
  const notice =
    "Open this URL, approve, then run /mcp auth-complete notion <redirect-url>:\nhttps://mcp.notion.com/authorize?x=1";
  expect(authorizeUrlOf(notice)).toBe("https://mcp.notion.com/authorize?x=1");
  expect(authorizeUrlOf("Open this URL:\nhttp://127.0.0.1:8765/authorize?x=1")).toBe(
    "http://127.0.0.1:8765/authorize?x=1",
  );
  expect(authorizeUrlOf("MCP server notion authorized")).toBeUndefined();
  expect(authNoticeOf({ entry: { customType: "mcp-auth", data: notice } })).toBe(notice);
  expect(authNoticeOf({ entry: { customType: "other", data: notice } })).toBeUndefined();
});

test("only a real MCP failure counts as one; a stray banner mentioning MCP does not", () => {
  expect(
    isMcpFailure("MCP server notion authorization code was rejected or expired; restart with /mcp auth-start notion."),
  ).toBe(true);
  expect(isMcpFailure("MCP server rea is not an OAuth HTTP server.")).toBe(false);
  expect(isMcpFailure("Unknown /mcp subcommand: bogus")).toBe(false);
  expect(isMcpFailure("Non-recommended model 'x': odd behavior is the default state")).toBe(false);
});

test("a server surface is reported by tool count, and a bare one says why it stayed empty", () => {
  const event = {
    type: "response",
    data: {
      mcpServers: [
        { name: "rea", toolCount: 228, status: "idle", authStatus: "unsupported" },
        { name: "notion", toolCount: 0, status: "needs_auth", authStatus: "notLoggedIn", lastError: "Unauthorized" },
      ],
    },
  };
  expect(surfaceOf(event, "notion")).toEqual({
    name: "notion",
    toolCount: 0,
    status: "needs_auth",
    authStatus: "notLoggedIn",
    lastError: "Unauthorized",
  });
  expect(connectionSummary(surfaceOf(event, "rea"))).toBe("도구 228개로 연결됐어요");
  expect(connectionSummary(surfaceOf(event, "notion"))).toContain("needs_auth");
  expect(connectionSummary(undefined)).toBe("서버 상태를 읽지 못했어요");
});

test("the catalog names each verified service once and an unknown id resolves to nothing", () => {
  const ids = catalogLines().map((line) => line.replace(/^- /, "").split(" · ")[0] ?? "");
  expect(new Set(ids).size).toBe(ids.length);
  expect(ids).toContain("notion");
  expect(catalogEntry("NOTION ")?.id).toBe("notion");
  expect(catalogEntry("airtable")).toBeUndefined();
});

test("the child omo keeps the lane's environment but loses the engine-trust pair that kills it", () => {
  const env = omoEnvironment("/agent", {
    HOME: "/home/me",
    PATH: "/bin",
    SENPI_ENGINE_TRUST: '{"v":1}',
    SENPI_ENGINE_TRUST_HOP: "1",
    SENPI_CODING_AGENT_DIR: "/elsewhere",
  });
  expect(env["SENPI_ENGINE_TRUST"]).toBeUndefined();
  expect(env["SENPI_ENGINE_TRUST_HOP"]).toBeUndefined();
  expect(env["HOME"]).toBe("/home/me");
  expect(env["OMO_CODING_AGENT_DIR"]).toBe("/agent");
  expect(env["SENPI_CODING_AGENT_DIR"]).toBe("/agent");
});

test("the agent dir comes from either env name and falls back to ~/.omo/agent", () => {
  expect(omoAgentDir({ OMO_CODING_AGENT_DIR: "/a", SENPI_CODING_AGENT_DIR: "/b" })).toBe("/a");
  expect(omoAgentDir({ SENPI_CODING_AGENT_DIR: "/b" })).toBe("/b");
  expect(omoAgentDir({ HOME: "/home/me" })).toBe("/home/me/.omo/agent");
});

const fakeDoor = (status: number, body: unknown, seen: { url: string; init: RequestInit | undefined }[]) =>
  (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(url), init });
    return new Response(JSON.stringify(body), { status });
  }) as unknown as typeof fetch;

test("take sends the hub key as x-hub with a POST and the state in the query", async () => {
  const seen: { url: string; init: RequestInit | undefined }[] = [];
  const take = await takeCallback("state-abc123", "k-test", fakeDoor(200, { found: true, query: "code=1" }, seen));
  expect(take).toEqual({ found: true, query: "code=1" });
  expect(seen[0]?.init?.method).toBe("POST");
  expect(new Headers(seen[0]?.init?.headers).get("x-hub")).toBe("k-test");
  expect(new URL(seen[0]!.url).searchParams.get("state")).toBe("state-abc123");
});

test("a refused hub key stops the wait instead of polling for ten minutes", async () => {
  await expect(takeCallback("state-abc123", "bad", fakeDoor(401, { error: "unauthorized" }, []))).rejects.toThrow(
    "대문 401",
  );
});

test("a missing callback or a door error is not found yet", async () => {
  expect(await takeCallback("state-abc123", "k", fakeDoor(200, { found: false }, []))).toEqual({ found: false });
  expect(await takeCallback("state-abc123", "k", fakeDoor(500, {}, []))).toEqual({ found: false });
  const down = (async () => {
    throw new Error("offline");
  }) as unknown as typeof fetch;
  expect(await takeCallback("state-abc123", "k", down)).toEqual({ found: false });
});

test("the key leaves the process on every attempt, including the ones that fail later", async () => {
  // The 401 short-circuit happens before the swallow, so the earlier test alone would still pass if the header were
  // dropped on the path a live door takes: a 500 or a thrown fetch must carry the key too (2026-12-08 review).
  const seen: { url: string; init: RequestInit | undefined }[] = [];
  await takeCallback("state-abc123", "k-live", fakeDoor(500, {}, seen));
  expect(new Headers(seen[0]?.init?.headers).get("x-hub")).toBe("k-live");
  const seen2: { url: string; init: RequestInit | undefined }[] = [];
  const down = (async (url: string | URL | Request, init?: RequestInit) => {
    seen2.push({ url: String(url), init });
    throw new Error("offline");
  }) as unknown as typeof fetch;
  await takeCallback("state-abc123", "k-live", down);
  expect(new Headers(seen2[0]?.init?.headers).get("x-hub")).toBe("k-live");
});

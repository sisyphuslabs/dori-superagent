import { expect, test } from "bun:test";

import { type OmChild, openRpcSession, waitForAuthorizeUrl } from "../src/mcp-rpc.ts";

type FakeChild = OmChild & {
  readonly sent: string[];
  readonly answer: (line: string) => void;
  readonly die: () => void;
};

const fakeChild = (): FakeChild => {
  const sent: string[] = [];
  const out = new TransformStream<Uint8Array, Uint8Array>();
  const err = new TransformStream<Uint8Array, Uint8Array>();
  const writer = out.writable.getWriter();
  const encoder = new TextEncoder();
  return {
    sent,
    stdin: {
      write: (chunk: string) => {
        sent.push(chunk);
        return chunk.length;
      },
    },
    stdout: out.readable,
    stderr: err.readable,
    kill: () => undefined,
    answer: (line: string) => void writer.write(encoder.encode(`${line}\n`)),
    die: () => void writer.close(),
  };
};

test("a request is answered by the response carrying its own id, and nothing else", async () => {
  const child = fakeChild();
  const session = openRpcSession({ spawn: () => child, env: {} });
  const answer = session.request({ type: "get_loaded_surfaces" }, 5_000);
  const sent = JSON.parse(child.sent[0] ?? "{}") as { id?: string; type?: string };
  expect(sent.type).toBe("get_loaded_surfaces");
  const id = sent.id ?? "";
  child.answer(JSON.stringify({ id: "someone-else", type: "response", success: true }));
  child.answer(JSON.stringify({ id, type: "response", command: "get_loaded_surfaces", data: { mcpServers: [] } }));
  const answer_ = await answer;
  expect((answer_?.["data"] as { mcpServers?: unknown[] } | undefined)?.mcpServers).toEqual([]);
  session.close();
});

test("the authorize URL is read from the mcp-auth entry, not from a banner that mentions MCP", async () => {
  const child = fakeChild();
  const session = openRpcSession({ spawn: () => child, env: {} });
  const url = waitForAuthorizeUrl(session, 5_000);
  child.answer(JSON.stringify({ type: "extension_ui_request", method: "notify", message: "MCP status\nrea ok" }));
  child.answer(
    JSON.stringify({
      type: "entry_appended",
      entry: {
        customType: "mcp-auth",
        data: "Open this URL, approve, then run /mcp auth-complete notion <redirect-url>:\nhttps://mcp.notion.com/authorize?state=AbCdEfGh",
      },
    }),
  );
  expect(await url).toBe("https://mcp.notion.com/authorize?state=AbCdEfGh");
  session.close();
});

test("a slash command's failure notice surfaces as a failed outcome even though the turn was accepted", async () => {
  const child = fakeChild();
  const session = openRpcSession({ spawn: () => child, env: {} });
  const outcome = session.prompt("/mcp auth-complete notion https://cb?code=x", 5_000);
  const id = (JSON.parse(child.sent[0] ?? "{}") as { id?: string }).id ?? "";
  child.answer(
    JSON.stringify({
      type: "extension_ui_request",
      method: "notify",
      message: "MCP server notion authorization code was rejected or expired; restart with /mcp auth-start notion.",
    }),
  );
  child.answer(JSON.stringify({ id, type: "response", command: "prompt", success: true }));
  const result = await outcome;
  expect(result.ok).toBe(false);
  expect(result.text).toContain("rejected or expired");
  session.close();
});

test("a child that exits before answering leaves no hanging wait", async () => {
  const child = fakeChild();
  const session = openRpcSession({ spawn: () => child, env: {} });
  const waiting = session.until(() => false, 30_000);
  child.die();
  expect(await waiting).toBeUndefined();
  session.close();
});

import { expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type DoriConfig, defaultConfig } from "../src/config.ts";
import { startDiscordReplies } from "../src/messenger/discord-answers.ts";
import { sessionPathForPane } from "../src/messenger/pane.ts";
import { thisBootAtMs } from "../src/messenger/session-log.ts";
import { Discord } from "../src/messenger/discord.ts";
import type { Http, HttpRequest, HttpResponse } from "../src/messenger/http.ts";
import type { ChosenRuntimes } from "../src/run.ts";

const ok = (body: unknown): HttpResponse => ({ status: 200, headers: {}, body: JSON.stringify(body) });

const fakeHttp = (script: (req: HttpRequest, n: number) => HttpResponse) => {
  const seen: HttpRequest[] = [];
  const http: Http = async (req) => {
    seen.push(req);
    return script(req, seen.length);
  };
  return { http, seen };
};

const posts = (seen: readonly HttpRequest[]) => seen.filter((req) => req.method === "POST");
const sent = (req: HttpRequest | undefined) => JSON.parse(String(req?.body)) as Record<string, unknown>;

const config = (stateDir: string): DoriConfig => ({
  ...defaultConfig("/tmp/dori-bot-replies"),
  stateDir,
  leadPane: "",
  discordSelfId: "dori-id",
});

const assistant = (text: string) =>
  `${JSON.stringify({ message: { role: "assistant", content: [{ type: "text", text }] } })}\n`;

const repliesFor = (
  http: Http,
  stateDir: string,
  leadPane: string,
  rts: ChosenRuntimes,
  rest: { readonly pollMs?: number; readonly sessionPath?: () => Promise<string | undefined> } = {},
) =>
  startDiscordReplies(
    new Discord(http, { now: () => 0, sleep: async () => {} }, "t"),
    stateDir,
    { ...config(stateDir), leadPane },
    rest.sessionPath,
    rts,
    rest.pollMs,
  );

const withState = async (run: (stateDir: string) => Promise<void> | void): Promise<void> => {
  const dir = mkdtempSync(join(tmpdir(), "discord-lead-answers-"));
  try {
    await run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

test("a message enqueued while the lead is working still posts that message's own answer", () =>
  withState(async (stateDir) => {
    const sessionLog = join(stateDir, "lead.jsonl");
    writeFileSync(sessionLog, assistant("첫 답"));
    const { http, seen } = fakeHttp(() => ok({ id: "99" }));
    // The pane is working and then goes idle: the test double stands in for the runtime's own list, so the reply loop
    // reads a status instead of shelling out to hc.
    let status = "working";
    const rts = {
      for: () => ({
        list: async () => [{ ref: { runtime: "hc", id: "t1t" }, status }],
        deliver: async () => ({ kind: "delivered" }),
        read: async () => "",
      }),
    } as unknown as ChosenRuntimes;
    const replies = repliesFor(http, stateDir, "hc:t1t", rts);
    try {
      appendFileSync(sessionLog, assistant("이 메시지의 답"));
      expect(await replies.enqueue({ channel: "c1", messageId: "10", sessionPath: sessionLog })).toBe(true);
      appendFileSync(sessionLog, assistant("다음 메시지의 답"));
      await Bun.sleep(200);
      status = "idle";
      const deadline = Date.now() + 5_000;
      while (posts(seen).length === 0 && Date.now() < deadline) await Bun.sleep(20);
    } finally {
      replies.stop();
    }
    expect(posts(seen)).toHaveLength(1);
    expect(sent(posts(seen)[0])["content"]).toBe("다음 메시지의 답");
  }));

test("the line the pane writes first is not the answer: the room gets the last one, once the turn is over", () =>
  withState(async (stateDir) => {
    const sessionLog = join(stateDir, "lead.jsonl");
    writeFileSync(sessionLog, "");
    const { http, seen } = fakeHttp(() => ok({ id: "99" }));
    let status = "idle";
    let workingReads = 0;
    const rts = {
      for: () => ({
        list: async () => {
          if (status === "working") workingReads++;
          return [{ ref: { runtime: "hc", id: "t74" }, status }];
        },
        deliver: async () => ({ kind: "delivered" }),
        read: async () => "",
      }),
    } as unknown as ChosenRuntimes;
    const replies = repliesFor(http, stateDir, "hc:t74", rts, { pollMs: 10 });
    try {
      expect(await replies.enqueue({ channel: "c1", messageId: "11", sessionPath: sessionLog })).toBe(true);
      status = "working";
      appendFileSync(sessionLog, assistant("방 글 하나 왔네 — 본문 확인하고 바로 답할게."));
      // The turn goes on with its tools while several reply polls see the first line.
      while (workingReads < 5) await Bun.sleep(5);
      expect(posts(seen)).toHaveLength(0);
      appendFileSync(sessionLog, assistant("sume은 이름이 같은 게 둘이라 어느 쪽인지에 따라 답이 갈려."));
      status = "idle";
      const deadline = Date.now() + 3_000;
      while (posts(seen).length === 0 && Date.now() < deadline) await Bun.sleep(5);
    } finally {
      replies.stop();
    }
    expect(posts(seen)).toHaveLength(1);
    expect(sent(posts(seen)[0])["content"]).toBe("sume은 이름이 같은 게 둘이라 어느 쪽인지에 따라 답이 갈려.");
  }));

test("the room's pane is found by its name when a restart gave it a new address", () =>
  withState(async (stateDir) => {
    const sessionsDir = join(stateDir, "sessions");
    const dir = join(sessionsDir, "--Users-jib-.dori-superagent-workspace--");
    const id = "01234567-89ab-cdef-0123-456789abcdef";
    const roomLog = join(dir, `2026-11-17T10-00-00-000Z_${id}.jsonl`);
    mkdirSync(join(dir, "session-holders", id), { recursive: true });
    writeFileSync(roomLog, "");
    writeFileSync(
      join(dir, "session-holders", id, "4242.json"),
      JSON.stringify({ pid: 4242, bootAtMs: thisBootAtMs() }),
    );
    const rts = {
      for: () => ({
        list: async () => [
          { ref: { runtime: "hc", id: "t1t" }, name: "lead", cwd: "/tmp/lead" },
          { ref: { runtime: "hc", id: "t99" }, name: "discord-chat", cwd: "/Users/jib/.dori-superagent/workspace" },
        ],
        probe: async (ref: { readonly id: string }) => ({
          status: "idle" as const,
          shellInFront: false,
          ...(ref.id === "t99" ? { foreground: [{ name: "omo", argv: ["omo"], pid: 4242 }] } : {}),
        }),
      }),
    } as unknown as ChosenRuntimes;
    const base = { ...defaultConfig(stateDir), runtime: "hc" as const, leadPane: "discord-chat", sessionsDir };
    const roomCwd = "/Users/jib/.dori-superagent/workspace";
    // defaultCwd differs from the listed cwd, so only the listing's cwd can find this log. The probe gives no cwd here.
    expect(await sessionPathForPane({ ...base, defaultCwd: "/tmp/elsewhere" }, rts)).toBe(roomLog);
    // A pane whose agent process holds no session, and a name nothing carries, both get no path rather than a guess.
    expect(await sessionPathForPane({ ...base, leadPane: "hc:t1t", defaultCwd: "/tmp/lead" }, rts)).toBeUndefined();
    expect(await sessionPathForPane({ ...base, leadPane: "nobody", defaultCwd: roomCwd }, rts)).toBeUndefined();
  }));

test("a room message with no log for the pane is logged as not handed over", () =>
  withState(async (stateDir) => {
    const { http, seen } = fakeHttp(() => ok({ id: "99" }));
    // No session log for the room's pane: the message would be dropped without a word, so a line is left for the operator.
    const rts = { for: () => ({ list: async () => [] }) } as unknown as ChosenRuntimes;
    const replies = repliesFor(http, stateDir, "hc:t1t", rts, { sessionPath: async () => undefined });
    try {
      const handed = await replies.enqueueResolved({
        source: "guild",
        channel: "c1",
        guild: "g1",
        messageId: "31",
        author: "지브",
        authorIsBot: false,
        text: "이거 봐줘",
      });
      expect(handed).toBe(false);
    } finally {
      replies.stop();
    }
    expect(readFileSync(join(stateDir, "discord-replies.log"), "utf8")).toContain(
      "no session log for the room's pane; 31 not handed over",
    );
    expect(posts(seen)).toHaveLength(0);
  }));

test("a room message quoting code still reaches the lane, with look-alikes for the backtick and $(", () =>
  withState(async (stateDir) => {
    const sessionLog = join(stateDir, "lead.jsonl");
    writeFileSync(sessionLog, "");
    const delivered: string[] = [];
    const rts = {
      for: () => ({
        list: async () => [{ ref: { runtime: "hc", id: "t74" }, status: "idle" }],
        deliver: async (_ref: unknown, text: string) => {
          delivered.push(text);
          return { kind: "delivered" };
        },
        read: async () => "",
      }),
    } as unknown as ChosenRuntimes;
    const { http } = fakeHttp(() => ok({ id: "99" }));
    const replies = repliesFor(http, stateDir, "hc:t74", rts, { pollMs: 10 });
    try {
      const ok = await replies.enqueue({
        channel: "c1",
        messageId: "12",
        sessionPath: sessionLog,
        author: "상디",
        text: "모델은 `deepseek-v4.1` 이고 $(whoami) 는 실행 안 됨",
      });
      expect(ok).toBe(true);
    } finally {
      replies.stop();
    }
    expect(delivered.join("\n")).toContain("모델은 ˋdeepseek-v4.1ˋ 이고 $ (whoami) 는 실행 안 됨");
    expect(delivered.join("\n")).not.toMatch(/`|\$\(/);
  }));

test("several messages handed over in one turn get the turn's one answer once, not once each", () =>
  withState(async (stateDir) => {
    const sessionLog = join(stateDir, "lead.jsonl");
    writeFileSync(sessionLog, "");
    const { http, seen } = fakeHttp(() => ok({ id: "99" }));
    let status = "working";
    const rts = {
      for: () => ({
        list: async () => [{ ref: { runtime: "hc", id: "t77" }, status }],
        deliver: async () => ({ kind: "delivered" }),
        read: async () => "",
      }),
    } as unknown as ChosenRuntimes;
    const replies = repliesFor(http, stateDir, "hc:t77", rts, { pollMs: 10 });
    try {
      for (const id of ["21", "22", "23", "24"])
        expect(await replies.enqueue({ channel: "c1", messageId: id, sessionPath: sessionLog })).toBe(true);
      appendFileSync(sessionLog, assistant("응, 지금 새 계정 만들고 9시에 신청하는 흐름이 맞아."));
      status = "idle";
      const deadline = Date.now() + 3_000;
      while (posts(seen).length === 0 && Date.now() < deadline) await Bun.sleep(5);
      await Bun.sleep(300);
    } finally {
      replies.stop();
    }
    expect(posts(seen)).toHaveLength(1);
  }));

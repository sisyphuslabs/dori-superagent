/**
 * The fakes a messenger round-trip test runs against: a pane whose turn is driven by counted status reads, an HTTP
 * recorder for the messenger's client, and a temp state dir. Nothing here understands a particular messenger.
 */
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { DoriConfig } from "../src/config.ts";
import { defaultConfig } from "../src/config.ts";
import type { Http, HttpRequest, HttpResponse } from "../src/messenger/http.ts";
import type { ChosenRuntimes } from "../src/run.ts";

export const ANSWER = "빌드는 node 22 로 올리면 다시 돈다. 로그의 ESM 경고는 원인이 아니다.";
const LEAD = "t99";

const ok = (body: unknown): HttpResponse => ({ status: 200, headers: {}, body: JSON.stringify(body) });

export const withState = async (run: (stateDir: string) => Promise<void> | void): Promise<void> => {
  const dir = mkdtempSync(join(tmpdir(), "channel-roundtrip-"));
  try {
    await run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

/** One answer in a session log, as the pane writes it. */
export const assistant = (text: string) =>
  `${JSON.stringify({ message: { role: "assistant", content: [{ type: "text", text }] } })}\n`;

/**
 * The lane's runtime: delivering the prompt starts the pane's turn (it lists as working, and the answer lands in its
 * log), and the turn ends after a few status reads, so the loop sees the working turn finish and then goes idle.
 */
export const laneRuntime = (sessionLog: string, delivered: string[], answer = ANSWER) => {
  let reads = 0;
  let started = false;
  return {
    for: () => ({
      list: async () => {
        if (!started) return [{ ref: { runtime: "hc", id: LEAD }, status: "idle" }];
        reads += 1;
        return [{ ref: { runtime: "hc", id: LEAD }, status: reads <= 3 ? "working" : "idle" }];
      },
      deliver: async (_ref: unknown, text: string) => {
        delivered.push(text);
        appendFileSync(sessionLog, assistant(answer));
        started = true;
        // Each prompt starts a new turn: the pane is working again for the next few reads.
        reads = 0;
        return { kind: "delivered" };
      },
      read: async () => "",
    }),
  } as unknown as ChosenRuntimes;
};

/** A messenger's client as a recorder: every request is kept, and the answer's post is the event a test waits on. */
export const recorder = () => {
  const seen: HttpRequest[] = [];
  let posted: () => void = () => {};
  const posting = new Promise<void>((resolve) => {
    posted = resolve;
  });
  const http: Http = async (req) => {
    seen.push(req);
    if (req.method === "POST" && !/getUpdates/.test(req.url)) posted();
    return ok({ id: "1", ok: true, result: { message_id: 5 }, channel: "C1", ts: "1.2" });
  };
  const posts = () => seen.filter((req) => req.method === "POST" && !/getUpdates/.test(req.url));
  return { http, seen, posting, posts };
};

export const config = (stateDir: string): DoriConfig => ({
  ...defaultConfig(stateDir),
  stateDir,
  runtime: "hc",
  leadPane: `hc:${LEAD}`,
});

/** A session log at the state dir, empty and ready for the pane's answer. */
export const sessionLogIn = (stateDir: string): string => {
  const path = join(stateDir, "lead.jsonl");
  writeFileSync(path, "");
  return path;
};

/** Text a client sent as a JSON body. */
export const bodyOf = (req: HttpRequest | undefined): Record<string, unknown> =>
  JSON.parse(String(req?.body)) as Record<string, unknown>;

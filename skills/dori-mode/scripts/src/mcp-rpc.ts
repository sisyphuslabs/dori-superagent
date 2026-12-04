/**
 * omo RPC 세션 하나를 열어 두고 슬래시 명령과 요청을 차례로 보낸다. `connect` 는 이 세션 하나를 auth-start 에서
 * auth-complete, 연결 확인까지 계속 쓴다(프로세스를 나누면 state 가 맞지 않는다 — mcp-connect.ts 머리말 참고).
 */
import { type RpcEvent, authNoticeOf, authorizeUrlOf, noticeOf } from "./mcp-connect.ts";

export type RpcOutcome = { readonly ok: boolean; readonly text: string };

export type RpcSession = {
  readonly prompt: (slash: string, timeoutMs?: number) => Promise<RpcOutcome>;
  readonly request: (request: Record<string, unknown>, timeoutMs?: number) => Promise<RpcEvent | undefined>;
  readonly until: (match: (event: RpcEvent) => boolean, timeoutMs: number) => Promise<RpcEvent | undefined>;
  readonly stderrTail: () => string;
  readonly close: () => void;
};

export type OmChild = {
  readonly stdin: { write: (chunk: string) => unknown };
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly kill: () => void;
};

export type SpawnOmo = (env: Readonly<Record<string, string>>) => OmChild;

export type RpcOptions = {
  readonly spawn: SpawnOmo;
  readonly env: Readonly<Record<string, string>>;
  readonly onEvent?: (event: RpcEvent) => void;
};

const DEFAULT_TIMEOUT_MS = 90_000;

const lines = async (stream: ReadableStream<Uint8Array>, onLine: (line: string) => void): Promise<void> => {
  const decoder = new TextDecoder();
  let pending = "";
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    pending += decoder.decode(value, { stream: true });
    for (let at = pending.indexOf("\n"); at >= 0; at = pending.indexOf("\n")) {
      const line = pending.slice(0, at).replace(/\r$/, "");
      pending = pending.slice(at + 1);
      if (line.trim()) onLine(line);
    }
  }
};

export const openRpcSession = (options: RpcOptions): RpcSession => {
  const child = options.spawn(options.env);
  const listeners = new Set<(event: RpcEvent) => void>();
  const history: RpcEvent[] = [];
  const waiters = new Map<string, (event: RpcEvent | undefined) => void>();
  let stderrText = "";
  let nextId = 0;
  let cursor = 0;

  const emit = (event: RpcEvent): void => {
    history.push(event);
    options.onEvent?.(event);
    const id = event["id"];
    if (typeof id === "string" && event["type"] === "response") waiters.get(id)?.(event);
    for (const listener of [...listeners]) listener(event);
  };

  void lines(child.stdout, (line) => {
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed === "object" && parsed !== null) emit(parsed as RpcEvent);
    } catch {}
  })
    .catch(() => undefined)
    .finally(() => emit({ type: "exit" }));
  void lines(child.stderr, (line) => {
    stderrText = `${stderrText}${line}\n`.slice(-4000);
  }).catch(() => undefined);

  const send = (request: Record<string, unknown>): void => {
    try {
      child.stdin.write(`${JSON.stringify(request)}\n`);
    } catch {}
  };

  const request = (payload: Record<string, unknown>, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<RpcEvent | undefined> =>
    new Promise((resolve) => {
      const id = `r${++nextId}`;
      const done = (event: RpcEvent | undefined): void => {
        if (!waiters.delete(id)) return;
        clearTimeout(timer);
        resolve(event);
      };
      const timer = setTimeout(() => done(undefined), timeoutMs);
      waiters.set(id, done);
      send({ ...payload, id });
    });

  const until = (match: (event: RpcEvent) => boolean, timeoutMs: number): Promise<RpcEvent | undefined> => {
    for (let at = cursor; at < history.length; at += 1) {
      const event = history[at];
      if (event !== undefined && match(event)) {
        cursor = at + 1;
        return Promise.resolve(event);
      }
    }
    return new Promise((resolve) => {
      const done = (event: RpcEvent | undefined): void => {
        if (!settled) {
          settled = true;
          listeners.delete(listener);
          clearTimeout(timer);
          resolve(event);
        }
      };
      let settled = false;
      const listener = (event: RpcEvent): void => {
        if (event["type"] === "exit") done(undefined);
        else if (match(event)) done(event);
      };
      const timer = setTimeout(() => done(undefined), timeoutMs);
      listeners.add(listener);
    });
  };

  const prompt = async (slash: string, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<RpcOutcome> => {
    const from = history.length;
    const response = await request({ type: "prompt", message: slash }, timeoutMs);
    if (response === undefined) return { ok: false, text: stderrText.trim() || "no answer from omo" };
    const notices = history.slice(from).flatMap((event) => {
      const notice = noticeOf(event);
      return notice === undefined ? [] : [notice];
    });
    const failure = notices.find((notice) =>
      /failed|rejected|expired|did not match|Unknown MCP|invalid|error/i.test(notice),
    );
    return { ok: response["success"] !== false && failure === undefined, text: failure ?? "" };
  };

  return {
    prompt,
    request,
    until,
    stderrTail: () => stderrText.trim(),
    close: () => {
      try {
        child.kill();
      } catch {}
    },
  };
};

export const waitForAuthorizeUrl = (session: RpcSession, timeoutMs = 60_000): Promise<string | undefined> =>
  session
    .until((event) => authNoticeOf(event) !== undefined, timeoutMs)
    .then((event) => {
      const notice = event === undefined ? undefined : authNoticeOf(event);
      return notice === undefined ? undefined : authorizeUrlOf(notice);
    });

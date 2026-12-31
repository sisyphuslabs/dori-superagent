import type { Clock } from "../run.ts";

export type HttpRequest = {
  readonly method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  /** Read-only RPCs may use POST. A create can have taken effect even when its response is a 5xx. */
  readonly replayable?: boolean;
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string | FormData | Uint8Array<ArrayBuffer>;
  /** How long the whole answer may take; without it, timeoutOf decides. */
  readonly timeoutMs?: number;
};
export type HttpResponse = {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
};
export type Http = (req: HttpRequest) => Promise<HttpResponse>;

const CALL_MS = 15_000;
const UPLOAD_MS = 300_000;

/** A dead connection answers nothing for ever, and the poll that waits on it hears nobody. A file may take minutes. */
export const timeoutOf = (req: HttpRequest): number =>
  req.timeoutMs ?? (req.body === undefined || typeof req.body === "string" ? CALL_MS : UPLOAD_MS);

export const fetchHttp: Http = async (req) => {
  const res = await fetch(req.url, {
    method: req.method,
    headers: req.headers,
    body: req.body,
    signal: AbortSignal.timeout(timeoutOf(req)),
  });
  const headers: Record<string, string> = {};
  res.headers.forEach((v, k) => {
    headers[k.toLowerCase()] = v;
  });
  return { status: res.status, headers, body: await res.text() };
};

export class MessengerError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
  }
}

/** This machine may not answer, or its record of that is unusable. Nothing was sent. */
export class AnswerRightError extends MessengerError {
  constructor(message: string) {
    super(message, 0);
  }
}

export class UnsafeMessageError extends Error {}

export const guardText = (text: string): string => {
  if (text.includes("$("))
    throw new UnsafeMessageError("message text contains $( ; build messages as data, never through a shell string");
  return text;
};

export type RetryPolicy = { readonly attempts: number; readonly baseMs: number; readonly maxMs: number };
export const DEFAULT_RETRY: RetryPolicy = { attempts: 5, baseMs: 1_000, maxMs: 60_000 };

export const withBackoff = async (
  http: Http,
  clock: Clock,
  req: HttpRequest,
  policy: RetryPolicy = DEFAULT_RETRY,
  retryAfterFromBody?: (body: string) => number | undefined,
): Promise<HttpResponse> => {
  let last: HttpResponse | undefined;
  for (let attempt = 0; attempt < policy.attempts; attempt++) {
    const replayable = req.replayable ?? req.method !== "POST";
    last = await http(req).catch((e: unknown) => {
      if (!(e instanceof DOMException && e.name === "TimeoutError")) throw e;
      const what = `no answer within ${timeoutOf(req) / 1000} s`;
      throw new MessengerError(
        replayable ? what : `${what}: outcome uncertain. Check the destination before retrying.`,
        0,
      );
    });
    if (last.status !== 429 && last.status < 500) return last;
    if (last.status >= 500 && !replayable)
      throw new MessengerError(
        `HTTP ${last.status}: outcome uncertain. Check the destination before retrying.`,
        last.status,
      );
    const header = Number(last.headers["retry-after"]);
    const fromBody = retryAfterFromBody?.(last.body);
    const waitS = Number.isFinite(header) && header > 0 ? header : fromBody;
    const waitMs = waitS !== undefined ? waitS * 1000 : Math.min(policy.maxMs, policy.baseMs * 2 ** attempt);
    if (attempt < policy.attempts - 1) await clock.sleep(Math.min(policy.maxMs, waitMs));
  }
  return last as HttpResponse;
};

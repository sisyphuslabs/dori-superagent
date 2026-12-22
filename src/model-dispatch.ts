// Model selection and rate-limit fallback wrapper around BYOM models.json.
import type { Deps } from "./harness.ts";
import { listModels, recordCooldown, resolveModel } from "./models.ts";
import type { ReasoningEffort, WorkProfile } from "./models.ts";
import { Refusal } from "./refusal.ts";

export type PickedModel = {
  readonly model?: string;
  readonly sourceId?: string;
  readonly effort?: ReasoningEffort;
};

export type RateLimitInfo = {
  readonly limited: boolean;
  readonly retryAfterMs: number;
  readonly reason: string;
};

type ExecOutcome = {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
};

type FallbackResult = {
  readonly result: ExecOutcome;
  readonly model?: string;
  readonly sourceId?: string;
  readonly attempts: number;
};

const DEFAULT_RETRY_MS = 300_000;
const MIN_RETRY_MS = 10_000;
const MAX_RETRY_MS = 3_600_000;
const RATE_LIMIT_RE = /\b429\b|rate.?limit|too many requests|quota exceeded|overloaded/i;
const RETRY_AFTER_RE = /retry[- ]after\s*[:=]\s*(\d+(?:\.\d+)?)\s*(s|sec|secs|seconds?|m|min|mins|minutes?)?\b/i;
const TRY_AGAIN_RE = /try again in\s+(\d+(?:\.\d+)?)\s*(s|sec|secs|seconds?|m|min|mins|minutes?)\b/i;

function parseRetryAfterMs(text: string): number {
  const match = RETRY_AFTER_RE.exec(text) ?? TRY_AGAIN_RE.exec(text);
  if (!match) return DEFAULT_RETRY_MS;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount)) return DEFAULT_RETRY_MS;
  const unit = (match[2] ?? "s").toLowerCase();
  const rawMs = unit.startsWith("m") ? amount * 60_000 : amount * 1000;
  return Math.min(MAX_RETRY_MS, Math.max(MIN_RETRY_MS, Math.round(rawMs)));
}

function extractReason(res: ExecOutcome): string {
  const lines = `${res.stderr}\n${res.stdout}`
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const matched = lines.find((line) => RATE_LIMIT_RE.test(line)) ?? lines[0] ?? "rate-limited";
  return matched.slice(0, 200);
}

export function isRateLimitFailure(res: ExecOutcome): RateLimitInfo {
  if (res.code === 0) return { limited: false, retryAfterMs: 0, reason: "" };
  const combined = `${res.stderr}\n${res.stdout}`;
  if (!RATE_LIMIT_RE.test(combined)) return { limited: false, retryAfterMs: 0, reason: "" };
  return { limited: true, retryAfterMs: parseRetryAfterMs(combined), reason: extractReason(res) };
}

export function selectConfiguredModel(
  root: string,
  opts?: { readonly explicit?: string; readonly profile?: WorkProfile; readonly now?: number },
): PickedModel {
  if (opts?.explicit) return { model: opts.explicit };
  if (listModels(root).length === 0) return {};
  const res = resolveModel(root, {
    ...(opts?.profile ? { profile: opts.profile } : {}),
    ...(opts?.now !== undefined ? { now: opts.now } : {}),
  });
  if (!res.ok) throw new Refusal(res.reason);
  return { model: res.source.model, sourceId: res.source.id, effort: res.source.reasoningEffort };
}

export async function runWithModelFallback(
  d: Deps,
  opts: { readonly explicit?: string; readonly profile?: WorkProfile },
  invoke: (picked: PickedModel) => Promise<ExecOutcome>,
): Promise<FallbackResult> {
  const maxAttempts = Math.max(1, listModels(d.store.root).length);
  let last: FallbackResult | undefined;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    let picked: PickedModel;
    try {
      picked = selectConfiguredModel(d.store.root, { ...opts, now: d.now() });
    } catch (err) {
      if (attempt > 0 && last !== undefined && err instanceof Refusal) return last;
      throw err;
    }
    const result = await invoke(picked);
    const outcome: FallbackResult = {
      result,
      ...(picked.model ? { model: picked.model } : {}),
      ...(picked.sourceId ? { sourceId: picked.sourceId } : {}),
      attempts: attempt + 1,
    };
    if (picked.sourceId && result.code !== 0) {
      const limit = isRateLimitFailure(result);
      if (limit.limited) {
        const now = d.now();
        recordCooldown(d.store.root, picked.sourceId, now + limit.retryAfterMs, limit.reason, now);
        last = outcome;
        continue;
      }
    }
    return outcome;
  }
  return last!;
}

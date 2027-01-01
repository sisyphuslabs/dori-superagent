// BYOM model source registry, cooldown tracking, and ordered fallback resolution.
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { dirname, join } from "node:path";
import { Refusal } from "./refusal.ts";
import { getSecretMeta } from "./vault-store.ts";

export const MODEL_PROVIDERS = [
  "claude-sub",
  "codex-sub",
  "anthropic",
  "openai",
  "openrouter",
  "openai-compatible",
] as const;
export const REASONING_EFFORTS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export const WORK_PROFILES = ["everyday", "deep", "fast"] as const;

export type ModelProvider = (typeof MODEL_PROVIDERS)[number];
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];
export type WorkProfile = (typeof WORK_PROFILES)[number];
export type ModelSource = {
  readonly id: string;
  readonly provider: ModelProvider;
  readonly model: string;
  readonly baseUrl?: string;
  readonly vaultSecretId?: string;
  readonly reasoningEffort: ReasoningEffort;
  readonly profiles: readonly WorkProfile[];
  readonly enabled: boolean;
};
export type ModelCooldown = {
  readonly sourceId: string;
  readonly until: number;
  readonly reason: string;
  readonly recordedAt: number;
};
type Skip = { readonly id: string; readonly reason: string };
type ResolveOpts = { readonly profile?: WorkProfile; readonly now?: number };
export type ModelResolution =
  | { readonly ok: true; readonly source: ModelSource; readonly skipped: readonly Skip[] }
  | { readonly ok: false; readonly reason: string; readonly nextResetAt?: number; readonly skipped: readonly Skip[] };

const MODEL_ID_RE = /^[a-z0-9][a-z0-9._-]{1,60}$/;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1"]);
const POSIX = process.platform !== "win32";
const chmod = (file: string, mode: number): void => (POSIX ? fs.chmodSync(file, mode) : undefined);
const modelsPath = (root: string): string => join(root, "models.json");
const cooldownsPath = (root: string): string => join(root, "model-cooldowns.json");

const writeAtomic = (file: string, data: unknown): void => {
  fs.mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    chmod(tmp, 0o600);
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
};
const readJsonArray = <T>(file: string, label: string): T[] => {
  if (!fs.existsSync(file)) return [];
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!Array.isArray(parsed)) throw new Refusal(`invalid ${label} file: expected JSON array`);
    return parsed as T[];
  } catch (err) {
    if (err instanceof Refusal) throw err;
    throw new Refusal(`corrupt ${label} file: ${file}`);
  }
};
const checkId = (id: string): string => {
  if (!MODEL_ID_RE.test(id)) throw new Refusal(`invalid model id ${JSON.stringify(id)}`);
  return id;
};
const checkBaseUrl = (raw: string): string => {
  const trimmed = raw.trim();
  const url = trimmed ? URL.parse(trimmed) : null;
  if (!url || url.username || url.password || !url.hostname) throw new Refusal(`invalid base URL: ${raw}`);
  const ok = url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname));
  if (!ok) throw new Refusal(`base URL must use https://, http://localhost, or http://127.0.0.1: ${trimmed}`);
  return trimmed;
};
const checkVaultSecret = (root: string, raw: string): string => {
  const sid = raw.trim();
  if (!sid) throw new Refusal("vaultSecretId must not be empty");
  const meta = getSecretMeta(root, sid);
  if (!meta) throw new Refusal(`unknown vault secret: ${sid}`);
  if (meta.revoked) throw new Refusal(`vault secret ${sid} is revoked`);
  return sid;
};
const checkProfiles = (raw?: readonly WorkProfile[]): WorkProfile[] => {
  const out: WorkProfile[] = [];
  for (const p of raw ?? []) {
    if (!(WORK_PROFILES as readonly string[]).includes(p)) throw new Refusal(`invalid profile ${JSON.stringify(p)}`);
    if (!out.includes(p)) out.push(p);
  }
  return out;
};
const readCooldowns = (root: string): ModelCooldown[] =>
  readJsonArray<ModelCooldown>(cooldownsPath(root), "model-cooldowns.json");
const dropCooldown = (root: string, id: string): boolean => {
  const cooldowns = readCooldowns(root);
  const next = cooldowns.filter((c) => c.sourceId !== id);
  if (next.length === cooldowns.length) return false;
  writeAtomic(cooldownsPath(root), next);
  return true;
};
const requireIdx = (models: readonly ModelSource[], id: string): number => {
  const idx = models.findIndex((m) => m.id === checkId(id));
  if (idx < 0) throw new Refusal(`unknown model source: ${id}`);
  return idx;
};

export const listModels = (root: string): ModelSource[] => readJsonArray<ModelSource>(modelsPath(root), "models.json");
export function addModel(
  root: string,
  input: {
    readonly id: string;
    readonly provider: ModelProvider;
    readonly model: string;
    readonly baseUrl?: string;
    readonly vaultSecretId?: string;
    readonly reasoningEffort?: ReasoningEffort;
    readonly profiles?: readonly WorkProfile[];
    readonly enabled?: boolean;
  },
): ModelSource {
  const id = checkId(input.id);
  if (!(MODEL_PROVIDERS as readonly string[]).includes(input.provider))
    throw new Refusal(`invalid provider ${JSON.stringify(input.provider)}`);
  const model = input.model.trim();
  if (!model) throw new Refusal("model name must not be empty");
  const reasoningEffort = input.reasoningEffort ?? "medium";
  if (!(REASONING_EFFORTS as readonly string[]).includes(reasoningEffort))
    throw new Refusal(`invalid reasoning effort ${JSON.stringify(reasoningEffort)}`);
  if (input.provider === "openai-compatible" && !input.baseUrl?.trim())
    throw new Refusal("openai-compatible provider requires baseUrl");
  const baseUrl = input.baseUrl !== undefined ? checkBaseUrl(input.baseUrl) : undefined;
  const vaultSecretId = input.vaultSecretId !== undefined ? checkVaultSecret(root, input.vaultSecretId) : undefined;
  const source: ModelSource = {
    id,
    provider: input.provider,
    model,
    ...(baseUrl !== undefined ? { baseUrl } : {}),
    ...(vaultSecretId !== undefined ? { vaultSecretId } : {}),
    reasoningEffort,
    profiles: checkProfiles(input.profiles),
    enabled: input.enabled ?? true,
  };
  const models = listModels(root);
  const idx = models.findIndex((m) => m.id === id);
  if (idx >= 0) models[idx] = source;
  else models.push(source);
  writeAtomic(modelsPath(root), models);
  return source;
}
export function removeModel(root: string, id: string): ModelSource {
  const models = listModels(root);
  const [removed] = models.splice(requireIdx(models, id), 1);
  writeAtomic(modelsPath(root), models);
  dropCooldown(root, id);
  return removed!;
}
export function setModelOrder(root: string, ids: readonly string[]): ModelSource[] {
  const models = listModels(root);
  const byId = new Map(models.map((m) => [m.id, m]));
  const seen = new Set<string>();
  const ordered: ModelSource[] = [];
  for (const id of ids) {
    if (seen.has(id)) throw new Refusal(`duplicate model id in order: ${id}`);
    const found = byId.get(id);
    if (!found) throw new Refusal(`unknown model source in order: ${id}`);
    seen.add(id);
    ordered.push(found);
  }
  if (ordered.length !== models.length) {
    const missing = models.filter((m) => !seen.has(m.id)).map((m) => m.id);
    throw new Refusal(`order must include all configured models; missing: ${missing.join(", ")}`);
  }
  writeAtomic(modelsPath(root), ordered);
  return ordered;
}
export function setModelEnabled(root: string, id: string, enabled: boolean): ModelSource {
  const models = listModels(root);
  const idx = requireIdx(models, id);
  const updated: ModelSource = { ...models[idx]!, enabled };
  models[idx] = updated;
  writeAtomic(modelsPath(root), models);
  return updated;
}
export function recordCooldown(
  root: string,
  id: string,
  untilMs: number,
  reason: string,
  now = Date.now(),
): ModelCooldown {
  requireIdx(listModels(root), id);
  if (!Number.isFinite(untilMs) || untilMs < 0) throw new Refusal("cooldown untilMs must be a finite timestamp");
  if (!Number.isFinite(now)) throw new Refusal("cooldown now must be a finite timestamp");
  const msg = reason.trim() || "rate-limited";
  const entry: ModelCooldown = { sourceId: id, until: untilMs, reason: msg, recordedAt: now };
  writeAtomic(cooldownsPath(root), [...readCooldowns(root).filter((c) => c.sourceId !== id), entry]);
  return entry;
}
export function clearCooldown(root: string, id: string): boolean {
  requireIdx(listModels(root), id);
  return dropCooldown(root, id);
}
export const activeCooldowns = (root: string, now = Date.now()): ModelCooldown[] =>
  readCooldowns(root).filter((c) => c.until > now);
export function resolveModel(root: string, opts?: ResolveOpts): ModelResolution {
  const profile = opts?.profile;
  if (profile !== undefined && !(WORK_PROFILES as readonly string[]).includes(profile))
    throw new Refusal(`invalid profile ${JSON.stringify(profile)}`);
  const now = opts?.now ?? Date.now();
  const sources = listModels(root);
  if (sources.length === 0) return { ok: false, reason: "no models configured", skipped: [] };
  const cooldowns = new Map(activeCooldowns(root, now).map((c) => [c.sourceId, c]));
  const skipped: Skip[] = [];
  let nextResetAt: number | undefined;
  for (const s of sources) {
    if (!s.enabled) skipped.push({ id: s.id, reason: "disabled" });
    else if (profile !== undefined && s.profiles.length > 0 && !s.profiles.includes(profile))
      skipped.push({ id: s.id, reason: `profile mismatch (want ${profile})` });
    else {
      const cd = cooldowns.get(s.id);
      if (!cd) return { ok: true, source: s, skipped };
      skipped.push({ id: s.id, reason: `cooldown until ${new Date(cd.until).toISOString()}: ${cd.reason}` });
      if (nextResetAt === undefined || cd.until < nextResetAt) nextResetAt = cd.until;
    }
  }
  if (nextResetAt !== undefined)
    return { ok: false, reason: "all matching models are cooling down", nextResetAt, skipped };
  const reason = profile ? `no enabled model matches profile ${profile}` : "all configured models are disabled";
  return { ok: false, reason, skipped };
}

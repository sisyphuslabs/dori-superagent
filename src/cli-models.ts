import { need, one, USAGE, type Args } from "./cli-args.ts";
import type { Deps } from "./harness.ts";
import {
  activeCooldowns,
  addModel,
  clearCooldown,
  listModels,
  MODEL_PROVIDERS,
  REASONING_EFFORTS,
  recordCooldown,
  removeModel,
  resolveModel,
  setModelEnabled,
  setModelOrder,
  WORK_PROFILES,
  type ModelCooldown,
  type ModelProvider,
  type ModelSource,
  type ReasoningEffort,
  type WorkProfile,
} from "./models.ts";
import { Refusal } from "./refusal.ts";

const parseProvider = (raw: string): ModelProvider => {
  if (!(MODEL_PROVIDERS as readonly string[]).includes(raw)) {
    throw new Refusal(`--provider must be one of ${MODEL_PROVIDERS.join(", ")}`);
  }
  return raw as ModelProvider;
};

const parseEffort = (raw: string | undefined): ReasoningEffort | undefined => {
  if (raw === undefined) return undefined;
  if (!(REASONING_EFFORTS as readonly string[]).includes(raw)) {
    throw new Refusal(`--effort must be one of ${REASONING_EFFORTS.join(", ")}`);
  }
  return raw as ReasoningEffort;
};

const parseProfile = (raw: string): WorkProfile => {
  if (!(WORK_PROFILES as readonly string[]).includes(raw)) {
    throw new Refusal(`--profile must be one of ${WORK_PROFILES.join(", ")}`);
  }
  return raw as WorkProfile;
};

const parseProfiles = (raw: readonly string[] | undefined): WorkProfile[] | undefined => {
  if (raw === undefined) return undefined;
  const out: WorkProfile[] = [];
  for (const part of raw.flatMap((v) => v.split(","))) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const profile = parseProfile(trimmed);
    if (!out.includes(profile)) out.push(profile);
  }
  return out;
};

const formatModelLine = (prefix: string, s: ModelSource): string =>
  `${prefix} ${s.id} provider=${s.provider} model=${s.model} effort=${s.reasoningEffort}`;

const formatModelRow = (index: number, s: ModelSource, cd: ModelCooldown | undefined): string => {
  const state = !s.enabled ? "disabled" : cd ? `cooldown(${new Date(cd.until).toISOString()})` : "ready";
  const profiles = s.profiles.length > 0 ? s.profiles.join(",") : "all";
  const extras = [s.vaultSecretId ? `secret=${s.vaultSecretId}` : "", s.baseUrl ? `base=${s.baseUrl}` : ""].filter(
    Boolean,
  );
  const head = `${index + 1}. ${s.id} ${state} provider=${s.provider} model=${s.model}`;
  return `${head} effort=${s.reasoningEffort} profiles=${profiles}${extras.length > 0 ? ` ${extras.join(" ")}` : ""}`;
};

export async function runModel(d: Deps, a: Args, sub: string | undefined): Promise<number> {
  const json = one(a, "json") === "true";
  switch (sub) {
    case "add": {
      const id = need(a.pos[2], "model id");
      const provider = parseProvider(need(one(a, "provider"), "--provider"));
      const model = need(one(a, "model"), "--model");
      const baseUrl = one(a, "base-url");
      const vaultSecretId = one(a, "vault-secret");
      const reasoningEffort = parseEffort(one(a, "effort"));
      const profiles = parseProfiles(a.flags.get("profile"));
      const source = addModel(d.store.root, {
        id,
        provider,
        model,
        ...(baseUrl !== undefined ? { baseUrl } : {}),
        ...(vaultSecretId !== undefined ? { vaultSecretId } : {}),
        ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
        ...(profiles !== undefined ? { profiles } : {}),
      });
      console.log(json ? JSON.stringify(source) : formatModelLine("MODEL_ADDED", source));
      return 0;
    }
    case "list": {
      const sources = listModels(d.store.root);
      const cooldowns = new Map(activeCooldowns(d.store.root, d.now()).map((c) => [c.sourceId, c]));
      if (json) {
        const rows = sources.map((s) => {
          const cd = cooldowns.get(s.id);
          return cd ? { ...s, cooldown: cd } : s;
        });
        console.log(JSON.stringify(rows));
      } else {
        for (let i = 0; i < sources.length; i++) {
          const source = sources[i]!;
          console.log(formatModelRow(i, source, cooldowns.get(source.id)));
        }
      }
      return 0;
    }
    case "remove": {
      const id = need(a.pos[2], "model id");
      const removed = removeModel(d.store.root, id);
      console.log(json ? JSON.stringify(removed) : `MODEL_REMOVED ${removed.id}`);
      return 0;
    }
    case "order": {
      const raw = need(a.pos[2], "comma-separated model ids");
      const ids = raw.split(",").map((part) => part.trim());
      if (ids.some((id) => id.length === 0)) throw new Refusal("model order contains an empty id");
      const ordered = setModelOrder(d.store.root, ids);
      console.log(json ? JSON.stringify(ordered) : `MODEL_ORDER ${ordered.map((m) => m.id).join(",")}`);
      return 0;
    }
    case "enable":
    case "disable": {
      const id = need(a.pos[2], "model id");
      const enabled = sub === "enable";
      const updated = setModelEnabled(d.store.root, id, enabled);
      const tag = enabled ? "MODEL_ENABLED" : "MODEL_DISABLED";
      console.log(json ? JSON.stringify(updated) : `${tag} ${updated.id}`);
      return 0;
    }
    case "cooldown": {
      const id = need(a.pos[2], "model id");
      const seconds = Number(need(one(a, "seconds"), "--seconds"));
      if (!Number.isFinite(seconds) || seconds <= 0) throw new Refusal("--seconds must be a positive number");
      const reason = one(a, "text") ?? "manual cooldown";
      const now = d.now();
      const cd = recordCooldown(d.store.root, id, Math.round(now + seconds * 1000), reason, now);
      console.log(
        json
          ? JSON.stringify(cd)
          : `MODEL_COOLDOWN ${cd.sourceId} until=${new Date(cd.until).toISOString()} reason=${cd.reason}`,
      );
      return 0;
    }
    case "clear": {
      const id = need(a.pos[2], "model id");
      const cleared = clearCooldown(d.store.root, id);
      console.log(json ? JSON.stringify({ sourceId: id, cleared }) : `MODEL_CLEARED ${id}`);
      return 0;
    }
    case "resolve": {
      const profileRaw = one(a, "profile");
      const profile = profileRaw !== undefined ? parseProfile(profileRaw) : undefined;
      const res = resolveModel(d.store.root, {
        ...(profile !== undefined ? { profile } : {}),
        now: d.now(),
      });
      if (!res.ok) {
        const at = res.nextResetAt !== undefined ? new Date(res.nextResetAt).toISOString() : undefined;
        throw new Refusal(at ? `${res.reason} (next reset at ${at})` : res.reason);
      }
      console.log(json ? JSON.stringify(res) : formatModelLine("MODEL_SELECTED", res.source));
      return 0;
    }
    default: {
      const detail = sub === undefined ? "missing model subcommand" : `unknown model command ${sub}`;
      throw new Refusal(
        `${detail} (expected: add, list, remove, order, enable, disable, cooldown, clear, resolve)\n\n${USAGE}`,
      );
    }
  }
}

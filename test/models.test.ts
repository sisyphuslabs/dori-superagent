import { describe, expect, test } from "bun:test";
import { statSync } from "node:fs";
import { join } from "node:path";
import { parse } from "../src/cli-args.ts";
import { runModel } from "../src/cli-models.ts";
import {
  activeCooldowns,
  addModel,
  clearCooldown,
  listModels,
  recordCooldown,
  removeModel,
  resolveModel,
  setModelEnabled,
  setModelOrder,
  type ModelCooldown,
  type ModelProvider,
  type ModelResolution,
  type ModelSource,
  type ReasoningEffort,
  type WorkProfile,
} from "../src/models.ts";
import { Refusal } from "../src/refusal.ts";
import { revokeSecret, setSecret } from "../src/vault-store.ts";
import { setup } from "./harness-setup.ts";
import { captureIo } from "./inbox-setup.ts";

const run = (d: ReturnType<typeof setup>["d"], argv: readonly string[]) => {
  const a = parse(["model", ...argv]);
  return captureIo(() => runModel(d, a, a.pos[1]));
};

describe("models registry and validation", () => {
  test("add, update in place, list, order, enable/disable, remove, and 0600 storage", () => {
    const { d } = setup();
    const root = d.store.root;
    expect(listModels(root)).toEqual([]);

    const a = addModel(root, {
      id: "claude-main",
      provider: "claude-sub",
      model: "claude-opus-4-6",
      reasoningEffort: "high",
      profiles: ["deep", "everyday"],
    });
    const b = addModel(root, { id: "codex-fast", provider: "codex-sub", model: "gpt-5.3-codex" });
    expect(a.enabled).toBe(true);
    expect(b.reasoningEffort).toBe("medium");
    expect(b.profiles).toEqual([]);
    expect(listModels(root).map((m) => m.id)).toEqual(["claude-main", "codex-fast"]);

    const updated = addModel(root, {
      id: "claude-main",
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      reasoningEffort: "max",
      profiles: ["everyday"],
    });
    expect(updated.provider).toBe("anthropic");
    expect(listModels(root).map((m) => m.id)).toEqual(["claude-main", "codex-fast"]);

    expect(setModelOrder(root, ["codex-fast", "claude-main"]).map((m) => m.id)).toEqual(["codex-fast", "claude-main"]);
    expect(() => setModelOrder(root, ["codex-fast"])).toThrow(Refusal);
    expect(() => setModelOrder(root, ["codex-fast", "codex-fast"])).toThrow(Refusal);
    expect(() => setModelOrder(root, ["codex-fast", "ghost"])).toThrow(Refusal);

    expect(setModelEnabled(root, "codex-fast", false).enabled).toBe(false);
    expect(setModelEnabled(root, "codex-fast", true).enabled).toBe(true);
    expect(() => setModelEnabled(root, "ghost", false)).toThrow(Refusal);
    if (process.platform !== "win32") expect(statSync(join(root, "models.json")).mode & 0o777).toBe(0o600);

    expect(removeModel(root, "claude-main").id).toBe("claude-main");
    expect(listModels(root).map((m) => m.id)).toEqual(["codex-fast"]);
    expect(() => removeModel(root, "claude-main")).toThrow(Refusal);
    expect(() => addModel(root, { id: "../bad", provider: "openai", model: "gpt-5" })).toThrow(Refusal);
    expect(() => addModel(root, { id: "bad-p", provider: "nope" as ModelProvider, model: "m" })).toThrow(Refusal);
    expect(() =>
      addModel(root, { id: "bad-e", provider: "openai", model: "m", reasoningEffort: "ultra" as ReasoningEffort }),
    ).toThrow(Refusal);
    expect(() =>
      addModel(root, { id: "bad-prof", provider: "openai", model: "m", profiles: ["slow" as WorkProfile] }),
    ).toThrow(Refusal);
  });

  test("validates openai-compatible baseUrl and vaultSecretId against real vault-store", () => {
    const { d } = setup();
    const root = d.store.root;
    const compat = (id: string, baseUrl?: string) =>
      addModel(root, { id, provider: "openai-compatible", model: "qwen3", ...(baseUrl ? { baseUrl } : {}) });

    expect(() => compat("local-1")).toThrow(/requires baseUrl/);
    expect(() => compat("local-1", "http://evil.com/v1")).toThrow(Refusal);
    expect(() => compat("local-1", "http://localhost.evil.com/v1")).toThrow(Refusal);
    expect(() => compat("local-1", "https://user:pass@api.example.com/v1")).toThrow(Refusal);
    expect(compat("ollama", "http://localhost:11434/v1").baseUrl).toBe("http://localhost:11434/v1");
    expect(compat("vllm", "http://127.0.0.1:8000/v1").baseUrl).toBe("http://127.0.0.1:8000/v1");

    expect(() =>
      addModel(root, { id: "or-1", provider: "openrouter", model: "x", vaultSecretId: "missing-key" }),
    ).toThrow(/unknown vault secret/);

    setSecret(root, { id: "or-key", value: "sk-or-v1-secret-12345678", origins: ["https://openrouter.ai"] });
    const orModel = addModel(root, {
      id: "or-1",
      provider: "openrouter",
      model: "anthropic/claude-sonnet-4",
      baseUrl: "https://openrouter.ai/api/v1",
      vaultSecretId: "or-key",
    });
    expect(orModel.vaultSecretId).toBe("or-key");

    revokeSecret(root, "or-key");
    expect(() =>
      addModel(root, { id: "or-2", provider: "openrouter", model: "openai/gpt-5", vaultSecretId: "or-key" }),
    ).toThrow(/revoked/);
  });
});

describe("fallback chain resolution, cooldowns, and profiles", () => {
  test("never falls back to unconfigured or disabled models and recovers at now >= until", () => {
    const { d } = setup();
    const root = d.store.root;
    const t0 = 1_700_000_000_000;

    const empty: ModelResolution = resolveModel(root, { now: t0 });
    expect(empty.ok).toBe(false);

    addModel(root, { id: "p1", provider: "claude-sub", model: "opus", profiles: ["deep"], reasoningEffort: "max" });
    addModel(root, { id: "p2", provider: "codex-sub", model: "codex", reasoningEffort: "high" });
    addModel(root, { id: "p3", provider: "openai", model: "gpt-4.1-mini", profiles: ["fast"], enabled: false });

    const fastRes = resolveModel(root, { profile: "fast", now: t0 });
    expect(fastRes.ok && fastRes.source.id).toBe("p2");
    if (fastRes.ok) expect(fastRes.skipped.map((s) => s.id)).toEqual(["p1"]);

    const cd1: ModelCooldown = recordCooldown(root, "p1", t0 + 120_000, "429 limit", t0);
    expect(cd1.until).toBe(t0 + 120_000);
    expect(activeCooldowns(root, t0).map((c) => c.sourceId)).toEqual(["p1"]);
    if (process.platform !== "win32") expect(statSync(join(root, "model-cooldowns.json")).mode & 0o777).toBe(0o600);

    const fallback = resolveModel(root, { profile: "deep", now: t0 + 10_000 });
    expect(fallback.ok && fallback.source.id).toBe("p2");
    if (fallback.ok) expect(fallback.skipped[0]?.id).toBe("p1");

    recordCooldown(root, "p2", t0 + 60_000, "quota exhausted", t0 + 10_000);
    const none = resolveModel(root, { profile: "deep", now: t0 + 20_000 });
    expect(none.ok).toBe(false);
    if (!none.ok) {
      expect(none.nextResetAt).toBe(t0 + 60_000);
      expect(none.skipped.map((s) => s.id)).toEqual(["p1", "p2", "p3"]);
    }

    const recoveredP2 = resolveModel(root, { profile: "deep", now: t0 + 60_000 });
    expect(recoveredP2.ok && recoveredP2.source.id).toBe("p2");
    const recoveredP1 = resolveModel(root, { profile: "deep", now: t0 + 120_000 });
    expect(recoveredP1.ok && recoveredP1.source.id).toBe("p1");

    recordCooldown(root, "p1", t0 + 300_000, "manual", t0);
    expect(clearCooldown(root, "p1")).toBe(true);
    expect(clearCooldown(root, "p1")).toBe(false);
    const afterClear = resolveModel(root, { profile: "deep", now: t0 });
    expect(afterClear.ok && afterClear.source.id).toBe("p1");

    setModelEnabled(root, "p1", false);
    setModelEnabled(root, "p2", false);
    const allDisabled = resolveModel(root, { now: t0 });
    expect(allDisabled.ok).toBe(false);
    if (!allDisabled.ok) expect(allDisabled.nextResetAt).toBeUndefined();
  });
});

describe("dori model CLI", () => {
  test("full CLI flow: add, list, order, disable/enable, cooldown, resolve, clear, remove", async () => {
    const { w, d } = setup();
    w.clock = 1_700_000_000_000;
    setSecret(d.store.root, { id: "oai-key", value: "sk-live-1234567890", origins: ["https://api.openai.com"] });

    const a1 = await run(d, [
      "add",
      "primary",
      "--provider",
      "claude-sub",
      "--model",
      "claude-opus-4-6",
      "--effort",
      "high",
      "--profile",
      "deep,everyday",
    ]);
    expect(a1.code).toBe(0);
    expect(a1.out).toBe("MODEL_ADDED primary provider=claude-sub model=claude-opus-4-6 effort=high");

    const a2 = await run(d, [
      "add",
      "backup",
      "--provider",
      "openai",
      "--model",
      "gpt-5",
      "--vault-secret",
      "oai-key",
      "--effort",
      "medium",
      "--json",
    ]);
    expect((JSON.parse(a2.out) as ModelSource).vaultSecretId).toBe("oai-key");

    const listed = await run(d, ["list"]);
    expect(listed.out).toContain("1. primary ready provider=claude-sub");
    expect(listed.out).toContain("2. backup ready provider=openai");
    expect((await run(d, ["order", "backup,primary"])).out).toBe("MODEL_ORDER backup,primary");
    await run(d, ["order", "primary,backup"]);

    const sel1 = await run(d, ["resolve", "--profile", "deep"]);
    expect(sel1.out).toBe("MODEL_SELECTED primary provider=claude-sub model=claude-opus-4-6 effort=high");

    const cd = await run(d, ["cooldown", "primary", "--seconds", "60", "--text", "429"]);
    expect(cd.out).toContain("MODEL_COOLDOWN primary until=");

    const sel2 = await run(d, ["resolve", "--profile", "deep", "--json"]);
    const sel2Parsed = JSON.parse(sel2.out) as ModelResolution;
    expect(sel2Parsed.ok && sel2Parsed.source.id).toBe("backup");

    await run(d, ["disable", "backup"]);
    await expect(run(d, ["resolve", "--profile", "deep"])).rejects.toThrow(/next reset at/);

    w.clock += 60_000;
    const recovered = await run(d, ["resolve", "--profile", "deep"]);
    expect(recovered.out).toBe("MODEL_SELECTED primary provider=claude-sub model=claude-opus-4-6 effort=high");

    await run(d, ["enable", "backup"]);
    expect((await run(d, ["clear", "primary"])).out).toBe("MODEL_CLEARED primary");
    expect((await run(d, ["remove", "backup"])).out).toBe("MODEL_REMOVED backup");
    await expect(run(d, ["bogus"])).rejects.toThrow(/unknown model command bogus/);
    await expect(run(d, [])).rejects.toThrow(/missing model subcommand/);
  });
});

import { describe, expect, test } from "bun:test";
import { review } from "../src/gate.ts";
import { startLane } from "../src/lanes.ts";
import { addNote } from "../src/memory-notes.ts";
import { watchMemory } from "../src/memory-watch.ts";
import {
  isRateLimitFailure,
  runWithModelFallback,
  selectConfiguredModel,
  type PickedModel,
  type RateLimitInfo,
} from "../src/model-dispatch.ts";
import { activeCooldowns, addModel, recordCooldown, setModelEnabled } from "../src/models.ts";
import { Refusal } from "../src/refusal.ts";
import { setup } from "./harness-setup.ts";

describe("isRateLimitFailure", () => {
  test("ignores exit 0 and non-rate-limit failures", () => {
    const ok: RateLimitInfo = isRateLimitFailure({ code: 0, stdout: "HTTP 429 rate limit", stderr: "overloaded" });
    expect(ok).toEqual({ limited: false, retryAfterMs: 0, reason: "" });

    const normal = isRateLimitFailure({ code: 1, stdout: "", stderr: "syntax error near token" });
    expect(normal).toEqual({ limited: false, retryAfterMs: 0, reason: "" });
  });

  test("detects rate limit patterns and parses/clamps retry-after hints", () => {
    const r429 = isRateLimitFailure({ code: 1, stdout: "", stderr: "HTTP 429 Too Many Requests\nRetry-After: 45" });
    expect(r429.limited).toBe(true);
    expect(r429.retryAfterMs).toBe(45_000);
    expect(r429.reason).toContain("429");

    const rMin = isRateLimitFailure({ code: 1, stdout: "Quota Exceeded; try again in 2 min", stderr: "" });
    expect(rMin.limited).toBe(true);
    expect(rMin.retryAfterMs).toBe(120_000);

    const rSec = isRateLimitFailure({ code: 2, stdout: "", stderr: "API overloaded, try again in 25sec" });
    expect(rSec.limited).toBe(true);
    expect(rSec.retryAfterMs).toBe(25_000);

    const rLow = isRateLimitFailure({ code: 1, stdout: "", stderr: "rate-limit hit, retry-after: 3" });
    expect(rLow.retryAfterMs).toBe(10_000);

    const rHigh = isRateLimitFailure({ code: 1, stdout: "", stderr: "rate limit exceeded, try again in 120m" });
    expect(rHigh.retryAfterMs).toBe(3_600_000);

    const rDef = isRateLimitFailure({ code: 1, stdout: "", stderr: "model overloaded right now" });
    expect(rDef.limited).toBe(true);
    expect(rDef.retryAfterMs).toBe(300_000);
  });
});

describe("selectConfiguredModel and runWithModelFallback", () => {
  test("empty models.json stays {}, explicit overrides, profile selects, exhausted refuses", () => {
    const { d } = setup();
    const root = d.store.root;
    const t0 = 1_700_000_000_000;

    const empty: PickedModel = selectConfiguredModel(root, { profile: "deep", now: t0 });
    expect(empty).toEqual({});

    expect(selectConfiguredModel(root, { explicit: "manual/model", profile: "deep", now: t0 })).toEqual({
      model: "manual/model",
    });

    addModel(root, {
      id: "fast-1",
      provider: "openai",
      model: "gpt-4.1-mini",
      profiles: ["fast"],
      reasoningEffort: "low",
    });
    addModel(root, {
      id: "deep-1",
      provider: "claude-sub",
      model: "claude-opus-4-6",
      profiles: ["deep"],
      reasoningEffort: "max",
    });

    expect(selectConfiguredModel(root, { profile: "deep", now: t0 })).toEqual({
      model: "claude-opus-4-6",
      sourceId: "deep-1",
      effort: "max",
    });
    expect(selectConfiguredModel(root, { explicit: "override/m", profile: "deep", now: t0 })).toEqual({
      model: "override/m",
    });

    recordCooldown(root, "deep-1", t0 + 60_000, "429", t0);
    expect(() => selectConfiguredModel(root, { profile: "deep", now: t0 + 1000 })).toThrow(Refusal);

    setModelEnabled(root, "fast-1", false);
    expect(() => selectConfiguredModel(root, { profile: "fast", now: t0 + 1000 })).toThrow(Refusal);
  });

  test("returns last 429 result when all fallbacks exhaust and stops on non-429 failure", async () => {
    const { w, d } = setup();
    w.clock = 1_700_000_000_000;
    addModel(d.store.root, { id: "m1", provider: "claude-sub", model: "model-1", profiles: ["deep"] });
    addModel(d.store.root, { id: "m2", provider: "codex-sub", model: "model-2", profiles: ["deep"] });

    const seen: string[] = [];
    const exhausted = await runWithModelFallback(d, { profile: "deep" }, async (picked) => {
      seen.push(picked.model ?? "");
      return { code: 1, stdout: "", stderr: "HTTP 429 retry-after: 30" };
    });
    expect(seen).toEqual(["model-1", "model-2"]);
    expect(exhausted.attempts).toBe(2);
    expect(exhausted.model).toBe("model-2");
    expect(exhausted.result.code).toBe(1);
    expect(activeCooldowns(d.store.root, w.clock).map((c) => c.sourceId)).toEqual(["m1", "m2"]);

    w.clock += 30_000;
    const nonLimit = await runWithModelFallback(d, { profile: "deep" }, async () => ({
      code: 2,
      stdout: "",
      stderr: "invalid flag",
    }));
    expect(nonLimit.attempts).toBe(1);
    expect(nonLimit.model).toBe("model-1");
    expect(activeCooldowns(d.store.root, w.clock)).toEqual([]);
  });
});

describe("review() and watchMemory() model dispatch wiring", () => {
  test("review() selects deep model, cools down on 429, falls back, and records model in receipt", async () => {
    const { w, d } = setup();
    w.clock = 1_700_000_000_000;
    const head = "c".repeat(40);
    w.gh = (argv) =>
      argv[1] === "view" ? { code: 0, stdout: JSON.stringify({ headRefOid: head }) } : { code: 0, stdout: "" };

    addModel(d.store.root, { id: "fast-only", provider: "openai", model: "fast-mini", profiles: ["fast"] });
    addModel(d.store.root, { id: "deep-1", provider: "claude-sub", model: "opus-primary", profiles: ["deep"] });
    addModel(d.store.root, { id: "deep-2", provider: "codex-sub", model: "codex-backup", profiles: ["deep"] });

    const tried: string[] = [];
    w.reviewer = (argv) => {
      const m = argv[argv.indexOf("--model") + 1] ?? "";
      tried.push(m);
      if (m === "opus-primary") return { code: 1, stdout: "", stderr: "HTTP 429 rate limit; retry-after: 90" };
      return { code: 0, stdout: "looks good\nVERDICT: CLEAR" };
    };

    const res = await review(d, "o/r#42");
    expect(res).toEqual({ verdict: "CLEAR", sha: head });
    expect(tried).toEqual(["opus-primary", "codex-backup"]);
    expect(d.store.receipt("o/r#42", head)?.model).toBe("codex-backup");

    const cds = activeCooldowns(d.store.root, w.clock);
    expect(cds).toHaveLength(1);
    expect(cds[0]?.sourceId).toBe("deep-1");
    expect(cds[0]?.until).toBe(w.clock + 90_000);
  });

  test("watchMemory() selects fast model, cools down on 429, and delivers nudge on fallback model", async () => {
    const { w, d, brief } = setup();
    w.clock = 1_700_000_000_000;
    const lane = await startLane(d, "watch-lane", brief, { group: "w1", cwd: d.store.root });
    w.panes.get(lane.paneId)!.status = "idle";
    addNote(d.store.root, { id: "tip-1", scope: "lane:watch-lane", body: "Run migrations first." });

    addModel(d.store.root, { id: "deep-only", provider: "claude-sub", model: "opus-deep", profiles: ["deep"] });
    addModel(d.store.root, { id: "fast-1", provider: "openai", model: "mini-primary", profiles: ["fast"] });
    addModel(d.store.root, { id: "fast-2", provider: "openrouter", model: "haiku-backup", profiles: ["fast"] });

    const tried: string[] = [];
    w.reviewer = (argv) => {
      const m = argv[argv.indexOf("--model") + 1] ?? "";
      tried.push(m);
      if (m === "mini-primary") return { code: 1, stdout: "", stderr: "Too Many Requests, try again in 2m" };
      return { code: 0, stdout: "NUDGE tip-1: Run migrations before testing." };
    };

    const res = await watchMemory(d, { laneKey: "watch-lane" });
    expect(res.skipped).toEqual([]);
    expect(res.nudges).toEqual([
      {
        laneKey: "watch-lane",
        noteId: "tip-1",
        nudge: "Run migrations before testing.",
        delivery: "DELIVERED",
      },
    ]);
    expect(tried).toEqual(["mini-primary", "haiku-backup"]);

    const cds = activeCooldowns(d.store.root, w.clock);
    expect(cds).toHaveLength(1);
    expect(cds[0]?.sourceId).toBe("fast-1");
    expect(cds[0]?.until).toBe(w.clock + 120_000);
  });
});

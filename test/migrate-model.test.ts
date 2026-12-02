import { describe, expect, test } from "bun:test";
import { agentModel, modelBeforePrompt } from "../src/migrate-model.ts";
import type { Probe } from "../src/runtime/types.ts";

const proc = (name: string, argv: string[]) => ({ name, argv });
const probe = (foreground: Probe["foreground"], agent: string | undefined = "omo"): Probe => ({
  status: "idle",
  shellInFront: false,
  foregroundExact: true,
  agentReported: true,
  ...(agent === undefined ? {} : { agent }),
  ...(foreground === undefined ? {} : { foreground }),
});

describe("agent model gate", () => {
  test("the model option is read before the prompt, after known value flags", () => {
    expect(modelBeforePrompt(["omo", "--model", "m:high", "prompt"])).toEqual({ value: "m:high", why: "" });
    expect(
      modelBeforePrompt(["omo", "--thinking", "high", "--model", "m:high", "--append-system-prompt", "p"]),
    ).toEqual({ value: "m:high", why: "" });
    expect(modelBeforePrompt(["omo", "--model=m:high", "prompt"])).toEqual({ why: "unknown option" });
  });

  test("conflicting --model flags and a model after -- are refused", () => {
    expect(modelBeforePrompt(["omo", "--model", "a", "--model", "b", "prompt"])).toEqual({
      why: "conflicting --model",
    });
    expect(modelBeforePrompt(["omo", "--model", "a", "--append-system-prompt", "p", "--model", "b"])).toEqual({
      why: "conflicting --model",
    });
    expect(modelBeforePrompt(["omo", "--model", "a", "--append-system-prompt", "p", "--thinking", "high"])).toEqual({
      value: "a",
      why: "",
    });
    expect(modelBeforePrompt(["omo", "--model", "a", "--model", "a", "prompt"])).toEqual({ value: "a", why: "" });
    expect(modelBeforePrompt(["omo", "prompt", "--model", "b"])).toEqual({ value: "b", why: "" });
    expect(modelBeforePrompt(["omo", "--provider", "p", "--model", "b"])).toEqual({ value: "b", why: "" });
    expect(modelBeforePrompt(["omo", "--system-prompt", "SECRET", "--model", "b"])).toEqual({
      value: "b",
      why: "",
    });
    expect(modelBeforePrompt(["omo", "--unknown", "x", "--model", "b"])).toEqual({ why: "unknown option" });
    expect(modelBeforePrompt(["omo", "-n", "--model", "wanted"])).toEqual({ why: "unsupported option" });
    expect(modelBeforePrompt(["omo", "--model", "m:high", "--thinking", "low"])).toEqual({
      why: "conflicting --thinking",
    });
    expect(modelBeforePrompt(["omo", "--thinking", "high", "--model", "m:high"])).toEqual({
      value: "m:high",
      why: "",
    });
    expect(modelBeforePrompt(["omo", "--thinking", "low", "--thinking", "high", "--model", "m:high"])).toEqual({
      why: "conflicting --thinking",
    });
    expect(modelBeforePrompt(["omo", "--thinking", "high", "--thinking", "high", "--model", "m:high"])).toEqual({
      why: "repeated --thinking",
    });
    expect(modelBeforePrompt(["omo", "--model", "m:high", "--provider"])).toEqual({
      why: "--provider without a value",
    });
    expect(modelBeforePrompt(["omo", "--model", "--thinking", "high"])).toEqual({ why: "--model without a value" });
    expect(modelBeforePrompt(["omo", "--model", "m", "--append-system-prompt"])).toEqual({
      why: "--append-system-prompt without a value",
    });
    expect(modelBeforePrompt(["omo", "--", "--model", "a"])).toEqual({ why: "no --model before the prompt" });
    expect(modelBeforePrompt(["omo", "--model", "a", "--", "--model", "b"])).toEqual({ value: "a", why: "" });
  });

  test("a helper process's --model cannot satisfy the gate", () => {
    const p = probe([
      proc("bash", ["bash", "-c", "helper --model wanted"]),
      proc("omo", ["omo", "--append-system-prompt", "p"]),
    ]);
    expect(agentModel(p)).toEqual({ why: "no --model before the prompt" });
  });

  test("a --model inside the prompt is not a match", () => {
    const p = probe([proc("omo", ["omo", "--append-system-prompt", "see --model wanted"])]);
    expect(agentModel(p)).toEqual({ why: "no --model before the prompt" });
  });

  test("a model after the system-prompt value is a real model option", () => {
    const p = probe([proc("omo", ["omo", "--append-system-prompt", "see", "--model", "wanted"])]);
    expect(agentModel(p)).toEqual({ value: "wanted", why: "" });
  });

  test("a foreground without preserved boundaries is refused", () => {
    const p = {
      ...probe([proc("omo", ["omo", "--append-system-prompt", "see", "--model", "wanted"])]),
      foregroundExact: false,
    };
    expect(agentModel(p)).toEqual({ why: "foreground argv not exact" });
  });

  test("a suffixed executable is not the reported agent", () => {
    const p = probe([proc("omo-helper", ["omo-helper", "--model", "wanted"])]);
    expect(agentModel(p)).toEqual({ why: "agent process not found" });
  });

  test("a dotted executable is not the reported agent", () => {
    const p = probe([proc("omo.worker", ["omo.worker", "--model", "wanted"])]);
    expect(agentModel(p)).toEqual({ why: "agent process not found" });
    const exe = probe([proc("omo.exe", ["omo.exe", "--model", "wanted"])]);
    expect(agentModel(exe)).toEqual({ value: "wanted", why: "" });
  });

  test("a foreground-name fallback without a reported agent is refused", () => {
    const p = {
      status: "idle" as const,
      shellInFront: false,
      foregroundExact: true,
      agent: "omo",
      foreground: [proc("omo", ["omo", "--model", "wanted"])],
    };
    expect(agentModel(p)).toEqual({ why: "agent not reported" });
  });

  test("multiple agent processes and an unknown agent both fail closed", () => {
    expect(agentModel(probe([proc("omo", ["omo", "--model", "a"]), proc("omo", ["omo", "--model", "b"])]))).toEqual({
      why: "agent process ambiguous",
    });
    expect(
      agentModel({ status: "idle", shellInFront: false, foregroundExact: true, foreground: [proc("omo", ["omo"])] }),
    ).toEqual({ why: "agent unknown" });
    expect(agentModel(probe([proc("bash", ["bash"])]))).toEqual({ why: "agent process not found" });
  });

  test("the agent's own --model is returned", () => {
    expect(
      agentModel(
        probe([proc("omo", ["omo", "--thinking", "high", "--model", "m:high", "--append-system-prompt", "p"])]),
      ),
    ).toEqual({ value: "m:high", why: "" });
  });
});

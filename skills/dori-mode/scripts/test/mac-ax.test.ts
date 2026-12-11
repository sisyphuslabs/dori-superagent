import { expect, test } from "bun:test";

import { notDone, pressRef } from "../src/mac-ax.ts";
import type { Engine, Reply } from "../src/mac-engine.ts";

const cannotComplete = (): Reply => ({
  error: {
    code: -32005,
    message: "AX action 'AXPress' failed (AXError(-25206))",
    data: { code: "AxActionFailed", disposition: { delivery: "not_delivered", retry: "safe" } },
  },
});
const landed = (opened = false): Reply => ({ result: { openedSurfaces: opened ? ["window"] : [] } });

const fake = (answers: { snapshot?: string[]; perform?: (ref: string, action: string) => Reply }) => {
  const calls: string[] = [];
  const settled: number[] = [];
  let snaps = [...(answers.snapshot ?? [])];
  const call = async (method: string, params: Record<string, unknown> = {}): Promise<Reply> => {
    calls.push(`${method}:${String(params["ref"] ?? params["action"] ?? "")}`);
    if (method === "ax.snapshot") return { result: { text: snaps.length > 1 ? snaps.shift() : (snaps[0] ?? "") } };
    if (method === "ax.perform") return answers.perform?.(String(params["ref"]), String(params["action"])) ?? landed();
    return { result: {} };
  };
  const engine: Engine = { call, close: async () => undefined };
  return { engine, calls, settled, settle: async () => void settled.push(1) };
};

test("a press AX cannot complete goes on with AXOpen, then AXConfirm, then AXPick", async () => {
  const tried: string[] = [];
  const f = fake({
    perform: (_ref, action) => {
      tried.push(action);
      return action === "AXConfirm" ? landed(true) : cannotComplete();
    },
  });
  const p = await pressRef(f.engine, "e343", "9", f.settle, () => undefined);
  expect(p.reply.error).toBeUndefined();
  expect(p.action).toBe("AXConfirm");
  expect(tried).toEqual(["AXPress", "AXOpen", "AXConfirm"]);
  expect(f.settled).toHaveLength(1);
  expect(f.calls.filter((c) => c.startsWith("ax.snapshot"))).toHaveLength(1);
});

const DEVICE = '- row [ref=e340]\n  - statictext [ref=e341]: "새삥"';

test("when no action lands on the ref it came from, the window is read again and the control found by name", async () => {
  const tried: string[] = [];
  const f = fake({
    snapshot: ["", `- outline "사이드바" [ref=e3]\n${DEVICE}`],
    perform: (ref, action) => {
      tried.push(`${ref}/${action}`);
      return ref === "e340" && action === "AXOpen" ? landed(true) : cannotComplete();
    },
  });
  const p = await pressRef(f.engine, "e34", "9", f.settle, (fresh) => /"새삥"/.test(fresh) ? "e340" : undefined);
  expect(p.reply.error).toBeUndefined();
  expect(tried).toEqual([
    "e34/AXPress",
    "e34/AXOpen",
    "e34/AXConfirm",
    "e34/AXPick",
    "e340/AXPress",
    "e340/AXOpen",
  ]);
  expect(f.settled).toHaveLength(1);
});

test("a press that may have landed stops the ladder, and a stop path refusal does too", async () => {
  const unsure: Reply = {
    error: {
      code: -32010,
      message: "input may have gone through",
      data: { code: "DeliveryUncertain", disposition: { delivery: "delivery_uncertain", retry: "unsafe" } },
    },
  };
  expect(notDone(unsure)).toBe(false);
  const f = fake({ perform: () => unsure });
  expect((await pressRef(f.engine, "e2", "9", f.settle, () => "e3")).reply).toEqual(unsure);
  expect(f.calls.filter((c) => c.startsWith("ax.perform"))).toHaveLength(1);
  const stop: Reply = {
    error: {
      code: -32014,
      message: "stop path",
      data: { code: "StopPathUnavailable", disposition: { delivery: "not_delivered", retry: "after_user" } },
    },
  };
  expect(notDone(stop)).toBe(false);
});

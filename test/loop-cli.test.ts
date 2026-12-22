import { describe, expect, test } from "bun:test";
import { parse } from "../src/cli-args.ts";
import { runLoop } from "../src/cli-loops.ts";
import { setup } from "./loop-setup.ts";

describe("dori loop budget arguments", () => {
  test("an empty DORI_MAX_LANES or DORI_MAX_STARTS is unset, and an empty --max-lanes is refused", async () => {
    const { d, add } = setup();
    add("item-one");
    const saved = { lanes: process.env["DORI_MAX_LANES"], starts: process.env["DORI_MAX_STARTS"] };
    process.env["DORI_MAX_LANES"] = "";
    process.env["DORI_MAX_STARTS"] = "";
    try {
      expect(await runLoop(d, parse(["--once", "--force"]), undefined)).toBe(0);
      expect(d.store.lastRun()?.status?.maxLanes).toBe(3);
      expect(d.store.lastRun()?.started).toEqual(["item-one (p5)"]);
      await expect(runLoop(d, parse(["--once", "--force", "--max-lanes", ""]), undefined)).rejects.toThrow(
        "--max-lanes and --max-starts whole numbers >= 0",
      );
    } finally {
      for (const [name, value] of [
        ["DORI_MAX_LANES", saved.lanes],
        ["DORI_MAX_STARTS", saved.starts],
      ] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});

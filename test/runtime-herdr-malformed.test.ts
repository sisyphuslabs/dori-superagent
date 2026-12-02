import { describe, expect, test } from "bun:test";
import { HerdrRuntime } from "../src/runtime/herdr/index.ts";
import { ok, recorder, ref } from "./herdr-recorder.ts";

describe("herdr probe exactness", () => {
  test("malformed process-info argv is not exact", async () => {
    const r = recorder((a) =>
      ok(
        a[1] === "get"
          ? { pane: { agent: "omo", agent_status: "idle" } }
          : { process_info: { foreground_processes: [{ name: "omo", argv: ["omo", 7] }] } },
      ),
    );
    const p = await new HerdrRuntime(r.exec, "").probe(ref("w1:p1"));
    expect(p.foregroundExact).toBeUndefined();
    expect(p.foreground).toEqual([{ name: "omo", argv: ["omo", "7"] }]);
  });
});

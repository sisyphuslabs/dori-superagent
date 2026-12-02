import { describe, expect, test } from "bun:test";
import type { ToolError } from "../src/runtime/exec.ts";
import { HerdrRuntime } from "../src/runtime/herdr/index.ts";
import { fail, recorder, ref } from "./herdr-recorder.ts";

describe("herdr launch redaction", () => {
  test("a failed pane run redacts the command from argv and echoed output", async () => {
    const secret = "omo --token SECRET-HERDR";
    const echoed = recorder(() => fail(`cannot run ${secret}`));
    const e1 = (await new HerdrRuntime(echoed.exec, "")
      .start(ref("w1:p2"), secret)
      .catch((e: unknown) => e)) as ToolError;
    expect(e1.message).not.toContain("SECRET-HERDR");
    expect(e1.message).toContain("<text>");

    const quiet = recorder(() => fail("run failed"));
    const e2 = (await new HerdrRuntime(quiet.exec, "")
      .start(ref("w1:p2"), secret)
      .catch((e: unknown) => e)) as ToolError;
    expect(e2.message).not.toContain("SECRET-HERDR");
  });

  test("a JSON-escaped multiline echo is omitted", async () => {
    const secret = "omo --token SECRET\n--prompt SECRET2";
    const r = recorder(() => fail(JSON.stringify({ error: { message: secret } })));
    const e = (await new HerdrRuntime(r.exec, "").start(ref("w1:p2"), secret).catch((x: unknown) => x)) as ToolError;
    expect(e.message).not.toContain("SECRET");
  });
});

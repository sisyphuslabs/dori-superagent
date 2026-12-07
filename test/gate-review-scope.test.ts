import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { review } from "../src/gate.ts";
import { setup } from "./harness-setup.ts";

const head = "c".repeat(40);

const renderPrompt = (name: string, text: string) => {
  const dir = mkdtempSync(join(tmpdir(), "dori-scope-prompts-"));
  process.env["DORI_PROMPTS_DIR"] = dir;
  const path = join(dir, name);
  writeFileSync(path, text);
  return path;
};

describe("a review judges the PR diff, not the base it builds on", () => {
  test("the prompt makes pr.diff the scope and keeps out-of-scope lines out of the verdict", async () => {
    const { w, d } = setup();
    w.gh = () => ({ code: 0, stdout: JSON.stringify({ headRefOid: head }) });
    const captured: string[] = [];
    w.reviewer = (argv) => {
      captured.push(argv.at(-1) ?? "");
      return { code: 0, stdout: "VERDICT: CLEAR" };
    };
    expect((await review(d, "o/r#90")).verdict).toBe("CLEAR");

    const text = captured[0]!;
    expect(text).toContain("Review pull request o/r#90 at exactly head " + head);
    expect(text).toContain("Judge only what pr.diff changed.");
    expect(text).toContain("out-of-scope: <file:line>");
    expect(text).toContain("they never turn the verdict into BLOCK");
  });

  test("a prompts dir overrides the review text and an empty VERDICT line is not one", async () => {
    const { w, d } = setup();
    const prompts: string[] = [];
    const exec = d.exec.bind(d);
    const deps = {
      ...d,
      exec: async (cmd: string, argv: readonly string[]) => {
        if (cmd === "gh") return { code: 0, stdout: JSON.stringify({ headRefOid: head }), stderr: "" };
        if (cmd !== "git") prompts.push(argv.at(-1) ?? "");
        return exec(cmd, argv);
      },
    };
    w.reviewer = () => ({ code: 0, stdout: "VERDICT: BLOCK" });
    const path = renderPrompt("review.md", "Review {{pr}} at {{sha}}.\nout-of-scope: kept\nVERDICT:");
    expect((await review(deps, "o/r#91")).verdict).toBe("BLOCK");
    expect(prompts[0]).toBe(`Review o/r#91 at ${head}.\nout-of-scope: kept\nVERDICT:`);

    w.reviewer = () => ({ code: 0, stdout: "VERDICT: " });
    writeFileSync(path, "Review {{pr}}.\nVERDICT: ");
    await expect(review(deps, "o/r#92")).rejects.toThrow("printed no VERDICT line");
    expect(d.store.receipt("o/r#92", head)).toBeUndefined();
  });

  afterEach(() => delete process.env["DORI_PROMPTS_DIR"]);
});

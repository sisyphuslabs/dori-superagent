import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { backlogImport } from "../src/backlog.ts";
import { isRepoName, parsePr, review } from "../src/gate.ts";
import { takeLock } from "../src/inbox-lock.ts";
import { resolveTarget } from "../src/target.ts";
import { scanVerdicts } from "../src/verdict.ts";
import { setup } from "./harness-setup.ts";

describe("harness security and reliability hardening", () => {
  test("reviewSandbox fails closed and cleans up if PR head moves during diff fetch", async () => {
    const { w, d } = setup();
    const first = "a".repeat(40);
    const second = "b".repeat(40);
    let jsonViews = 0;
    w.gh = (argv) => {
      if (argv[1] === "view" && argv.includes("--json")) {
        jsonViews += 1;
        return { code: 0, stdout: JSON.stringify({ headRefOid: jsonViews === 1 ? first : second }) };
      }
      if (argv[1] === "view") return { code: 0, stdout: "title: moved" };
      if (argv[1] === "diff") return { code: 0, stdout: "diff --git a/x b/x" };
      return { code: 1, stdout: "" };
    };
    let reviewed = false;
    w.reviewer = () => {
      reviewed = true;
      return { code: 0, stdout: "VERDICT: CLEAR" };
    };
    await expect(review(d, "o/r#91")).rejects.toThrow("head moved");
    expect(reviewed).toBe(false);
    expect(d.store.receipt("o/r#91", first)).toBeUndefined();
    const sandboxRoot = join(d.store.root, "review-sandbox");
    expect(existsSync(sandboxRoot) ? readdirSync(sandboxRoot) : []).toEqual([]);
  });

  test("scanVerdicts treats conflicting plain verdicts as ambiguous while allowing repeated identical verdicts", () => {
    expect(scanVerdicts("VERDICT: BLOCK\nVERDICT: CLEAR")).toEqual({
      kind: "ambiguous",
      values: ["BLOCK", "CLEAR"],
    });
    expect(scanVerdicts("VERDICT: CLEAR\nVERDICT: CLEAR")).toEqual({
      kind: "verdict",
      verdict: "CLEAR",
    });
  });

  test("omo-host inbox files round-trip with runtime omo-host instead of hc", () => {
    const { d } = setup();
    const omoRef = { runtime: "omo-host" as const, id: "11111111-2222-3333-4444-555555555555" };
    d.store.enqueue(omoRef, { at: 100, from: "lead", text: "ping" });
    expect(d.store.inboxPanes()).toEqual([omoRef]);
    expect(d.store.queued(omoRef)).toHaveLength(1);
    expect(resolveTarget(d, `omo-host:${omoRef.id}`)).toEqual(omoRef);
    expect(() => resolveTarget(d, "omo-host:not-a-uuid")).toThrow("not a session ref");
  });

  test("Store.lane, saveLane and briefPath reject path traversal keys", () => {
    const { d } = setup();
    writeFileSync(
      join(d.store.root, "outside.json"),
      JSON.stringify({
        key: "../outside",
        paneId: "w1:p9",
        tabId: "",
        brief: "",
        cwd: "",
        status: "ready",
        createdAt: 1,
        lastActivityAt: 1,
        nudges: 0,
        log: [],
      }),
    );
    expect(d.store.lane("../outside")).toBeUndefined();
    expect(() => resolveTarget(d, "../outside")).toThrow("unknown target");
    expect(() => d.store.briefPath("../outside")).toThrow("invalid path segment");
    expect(() =>
      d.store.saveLane({
        key: "../outside",
        sessionRef: { runtime: "herdr", id: "w1:p9" },
        paneId: "w1:p9",
        tabId: "",
        brief: "",
        cwd: "",
        status: "working",
        createdAt: 1,
        lastActivityAt: 1,
        nudges: 0,
        log: [],
      }),
    ).toThrow("invalid path segment");
  });

  test("parsePr and backlogImport reject dot segments and leading-dash repo segments while keeping dotfiles repos", async () => {
    const { d } = setup();
    expect(isRepoName("owner/.dorifiles")).toBe(true);
    expect(parsePr("owner/.github#4")).toEqual({ repo: "owner/.github", number: 4, id: "owner/.github#4" });
    for (const bad of ["owner/..#1", "../repo#1", "owner/.#1", "-owner/repo#1", "owner/-repo#1"]) {
      expect(() => parsePr(bad)).toThrow("PR must look like");
    }
    await expect(backlogImport(d, "owner/..")).rejects.toThrow("repo must look like");
    await expect(backlogImport(d, "-owner/repo")).rejects.toThrow("repo must look like");
  });

  test("takeLock uses a unique nonce so a stale release cannot remove a newer holder's lock", () => {
    const { d } = setup();
    const lock = join(d.store.root, "inbox", "nonce.lock");
    const releaseFirst = takeLock(lock, 1000, 60_000)!;
    expect(releaseFirst).toBeDefined();
    // Simulate takeover by another holder (even in the same process at the exact same timestamp).
    const firstBody = readFileSync(lock, "utf8");
    const replacement = JSON.stringify({ ...JSON.parse(firstBody), nonce: "newer-holder" });
    writeFileSync(lock, replacement);
    releaseFirst();
    expect(existsSync(lock)).toBe(true);
    expect(readFileSync(lock, "utf8")).toBe(replacement);
  });
});

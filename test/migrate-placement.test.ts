import { describe, expect, test } from "bun:test";
import { parse } from "../src/cli-args.ts";
import { migrate } from "../src/migrate.ts";
import { runMigrate } from "../src/migrate-cli.ts";
import { refText } from "../src/refs.ts";
import { readJournal, writeJournal } from "../src/store-journal.ts";
import { href } from "./fake.ts";
import { terminal } from "./fake-hc.ts";
import { rolesWorld } from "./migrate-setup.ts";

describe("dori migrate: placement and model gates", () => {
  test("--cwd/--space move a role within one runtime instead of SKIP", async () => {
    const { w, d, lines, opts } = rolesWorld();
    w.hc.terminals.set("t9", terminal({ cwd: "/home/aip/projects/KST" }));
    d.store.setRole("lead", { runtime: "hc", id: "t9" });
    expect(await migrate(d, { role: "lead" }, opts({ cwd: "/home/aip/spaces/general", space: "총괄" }))).toBe(0);
    expect(lines).toEqual(["MIGRATED lead hc:t9 -> hc:t1"]);
    expect(refText(d.store.roles().lead!)).toBe("hc:t1");
    const run = w.hc.calls.find((args) => args[0] === "run")!;
    expect(run).toContain("/home/aip/spaces/general");
    expect(run).toContain("space=총괄");
  });

  test("DORI_LEAD_AGENT_CMD pins a migrated lead only; Duty keeps the shared command", async () => {
    const { w, d, opts } = rolesWorld();
    const old = process.env["DORI_LEAD_AGENT_CMD"];
    process.env["DORI_LEAD_AGENT_CMD"] = "omo --model chatgpt-subscription/gpt-6.2-sol:high";
    try {
      expect(await migrate(d, { role: "lead" }, opts())).toBe(0);
      expect(w.hc.sent[0]!.text).toStartWith(
        "omo --model chatgpt-subscription/gpt-6.2-sol:high --append-system-prompt ",
      );
      expect(await migrate(d, { role: "duty" }, opts())).toBe(0);
      expect(w.hc.sent[1]!.text).toStartWith("omo --append-system-prompt ");
      expect(w.hc.sent[1]!.text).not.toContain("gpt-6.2-sol");
    } finally {
      if (old === undefined) delete process.env["DORI_LEAD_AGENT_CMD"];
      else process.env["DORI_LEAD_AGENT_CMD"] = old;
    }
  });

  test("--require-model rolls back when the new argv lacks it, and switches when it carries it", async () => {
    const miss = rolesWorld();
    expect(
      await migrate(miss.d, { role: "lead" }, miss.opts({ cwd: "/neutral", requireModel: "gpt-6.2-sol:high" })),
    ).toBe(3);
    expect(miss.lines[0]).toStartWith(
      "MIGRATE_ROLLBACK lead hc:t1 model gpt-6.2-sol:high is not the replacement's effective --model (no --model before the prompt)",
    );
    expect(refText(miss.d.store.roles().lead!)).toBe("w1:p1");
    expect(miss.w.hc.terminals.size).toBe(0);

    const hit = rolesWorld();
    hit.state.onSleep = () => {
      const t = hit.w.hc.terminals.get("t1");
      if (t) t.foreground = { name: "omo", argv: ["omo", "--model", "gpt-6.2-sol:high"], pid: 4242 };
    };
    expect(
      await migrate(hit.d, { role: "lead" }, hit.opts({ cwd: "/neutral", requireModel: "gpt-6.2-sol:high" })),
    ).toBe(0);
    expect(hit.lines).toEqual(["MIGRATED lead w1:p1 -> hc:t1"]);
    expect(refText(hit.d.store.roles().lead!)).toBe("hc:t1");
  });

  test("--require-model checks the --model option only and never prints the rest of the argv", async () => {
    const { w, d, lines, opts, state } = rolesWorld();
    state.onSleep = () => {
      const t = w.hc.terminals.get("t1");
      if (t)
        t.foreground = {
          name: "omo",
          argv: ["omo", "--append-system-prompt", "SECRET-PROMPT gpt-6.2-sol:high", "--model", "other"],
          pid: 1,
        };
    };
    expect(await migrate(d, { role: "lead" }, opts({ cwd: "/neutral", requireModel: "gpt-6.2-sol:high" }))).toBe(3);
    expect(lines[0]).toContain("mismatch");
    expect(lines[0]).not.toContain("SECRET-PROMPT");
    expect(lines[0]).not.toContain("other");
  });

  test("exactly one target is required; placement/model flags cannot ride along with a lane or --all", async () => {
    const { w, d, opts } = rolesWorld();
    await expect(migrate(d, { lane: "k", role: "lead" }, opts())).rejects.toThrow(/exactly one of --lane/);
    await expect(migrate(d, { lane: "k" }, opts({ cwd: "/neutral", space: "총괄" }))).rejects.toThrow(
      /apply to --role only/,
    );
    await expect(migrate(d, { all: true }, opts({ cwd: "/neutral" }))).rejects.toThrow(/apply to --role only/);
    expect(w.hc.terminals.size).toBe(0);
  });

  test("--space and --require-model need an explicit --cwd; loops have no agent to verify", async () => {
    const { d, opts } = rolesWorld();
    await expect(migrate(d, { role: "lead" }, opts({ space: "총괄" }))).rejects.toThrow(/need --cwd/);
    await expect(migrate(d, { role: "lead" }, opts({ requireModel: "m:high" }))).rejects.toThrow(/need --cwd/);
    await expect(migrate(d, { role: "duty-loop" }, opts({ cwd: "/neutral", requireModel: "m:high" }))).rejects.toThrow(
      /needs an agent role/,
    );
  });

  test("a retry reuses the journal's cwd/space/model and refuses conflicting flags", async () => {
    const conflict = rolesWorld();
    writeJournal(conflict.d.store.root, {
      name: "lead",
      kind: "role",
      phase: "hold",
      from: href("w1:p1"),
      to: "hc",
      at: 1,
      cwd: "/neutral",
      space: "총괄",
      requireModel: "gpt-6.2-sol:high",
    });
    await expect(migrate(conflict.d, { role: "lead" }, conflict.opts({ cwd: "/elsewhere" }))).rejects.toThrow(
      /was started with --cwd \/neutral/,
    );

    const added = rolesWorld();
    writeJournal(added.d.store.root, {
      name: "lead",
      kind: "role",
      phase: "opened",
      from: href("w1:p1"),
      to: "hc",
      at: 1,
      cwd: "/neutral",
    });
    await expect(
      migrate(added.d, { role: "lead" }, added.opts({ cwd: "/neutral", requireModel: "m:high" })),
    ).rejects.toThrow(/was started with no requireModel/);

    const noCwd = rolesWorld();
    writeJournal(noCwd.d.store.root, {
      name: "lead",
      kind: "role",
      phase: "opened",
      from: href("w1:p1"),
      to: "hc",
      at: 1,
    });
    await expect(migrate(noCwd.d, { role: "lead" }, noCwd.opts({ cwd: "/neutral" }))).rejects.toThrow(
      /was started with no cwd/,
    );

    const resumed = rolesWorld();
    writeJournal(resumed.d.store.root, {
      name: "lead",
      kind: "role",
      phase: "hold",
      from: href("w1:p1"),
      to: "hc",
      at: 1,
      cwd: "/neutral",
      space: "총괄",
      requireModel: "gpt-6.2-sol:high",
    });
    resumed.state.onSleep = () => {
      const t = resumed.w.hc.terminals.get("t1");
      if (t) t.foreground = { name: "omo", argv: ["omo", "--model", "gpt-6.2-sol:high"], pid: 1 };
    };
    expect(await migrate(resumed.d, { role: "lead" }, resumed.opts())).toBe(0);
    const run = resumed.w.hc.calls.find((args) => args[0] === "run")!;
    expect(run).toContain("/neutral");
    expect(run).toContain("space=총괄");
  });

  test("a probe that keeps failing keeps a recoverable opened journal", async () => {
    const { w, d, lines, opts } = rolesWorld();
    w.hc.knobs.getError = "unavailable";
    expect(await migrate(d, { role: "lead" }, opts({ cwd: "/neutral" }))).toBe(3);
    expect(lines[0]).toContain("probe failed for 3 min");
    expect(lines[0]).toContain("journal kept");
    expect(lines[0]).not.toContain("get refused");
    expect(refText(d.store.roles().lead!)).toBe("w1:p1");
    expect(readJournal(d.store.root, "lead")?.phase).toBe("opened");

    delete w.hc.knobs.getError;
    expect(await migrate(d, { role: "lead" }, opts())).toBe(0);
    expect(readJournal(d.store.root, "lead")).toBeUndefined();
    expect(refText(d.store.roles().lead!)).toBe("hc:t1");
  });

  test("a retry with a journaled model rolls back on a mismatched model", async () => {
    const { w, d, lines, opts, state } = rolesWorld();
    writeJournal(d.store.root, {
      name: "lead",
      kind: "role",
      phase: "hold",
      from: href("w1:p1"),
      to: "hc",
      at: 1,
      cwd: "/neutral",
      space: "총괄",
      requireModel: "gpt-6.2-sol:high",
    });
    state.onSleep = () => {
      const t = w.hc.terminals.get("t1");
      if (t) t.foreground = { name: "omo", argv: ["omo", "--model", "other"], pid: 1 };
    };
    expect(await migrate(d, { role: "lead" }, opts())).toBe(3);
    expect(lines[0]).toContain("mismatch");
    expect(lines[0]).not.toContain("other");
    expect(refText(d.store.roles().lead!)).toBe("w1:p1");
  });

  test("a blank --space is refused before any session opens", async () => {
    const { w, d } = rolesWorld();
    await expect(
      runMigrate(d, parse(["migrate", "--role", "lead", "--cwd", "/neutral", "--space", "  ", "--dry-run"])),
    ).rejects.toThrow(/non-empty name/);
    expect(w.hc.terminals.size).toBe(0);
  });

  test("an empty --cwd is refused before it can resolve to the caller's directory", async () => {
    const { w, d } = rolesWorld();
    await expect(
      runMigrate(d, parse(["migrate", "--role", "lead", "--cwd", "", "--space", "총괄", "--dry-run"])),
    ).rejects.toThrow(/non-empty/);
    expect(w.hc.terminals.size).toBe(0);
  });

  test("a blank DORI_LEAD_AGENT_CMD keeps the shared command", async () => {
    const { w, d, opts } = rolesWorld();
    const old = process.env["DORI_LEAD_AGENT_CMD"];
    process.env["DORI_LEAD_AGENT_CMD"] = "   ";
    try {
      expect(await migrate(d, { role: "lead" }, opts())).toBe(0);
      expect(w.hc.sent[0]!.text).toStartWith("omo --append-system-prompt ");
    } finally {
      if (old === undefined) delete process.env["DORI_LEAD_AGENT_CMD"];
      else process.env["DORI_LEAD_AGENT_CMD"] = old;
    }
  });

  test("a herdr role migration uses --cwd for the workspace and the tab", async () => {
    const { w, d, opts } = rolesWorld();
    await migrate(d, { role: "lead" }, opts({ to: "herdr", cwd: "/neutral", waitMinutes: 0 }));
    const creates = w.calls.filter(
      (c) => c.cmd === "herdr" && (c.argv[0] === "workspace" || c.argv[0] === "tab") && c.argv[1] === "create",
    );
    expect(creates).toHaveLength(2);
    for (const c of creates) expect(c.argv.join(" ")).toContain("--cwd /neutral");
  });
});

import { describe, expect, test } from "bun:test";
import { migrate } from "../src/migrate.ts";
import { readJournal } from "../src/store-journal.ts";
import { terminal } from "./fake-hc.ts";
import { rolesWorld } from "./migrate-setup.ts";

describe("replacement reverification on retry", () => {
  test("a replacement that dies between attempts is rolled back, not closed over", async () => {
    const { w, d, lines, opts } = rolesWorld();
    w.hc.terminals.set("t9", terminal());
    d.store.setRole("lead", { runtime: "hc", id: "t9" });
    w.hc.knobs.killError = "unavailable";
    expect(await migrate(d, { role: "lead" }, opts({ cwd: "/neutral" }))).toBe(3);
    expect(readJournal(d.store.root, "lead")?.phase).toBe("switched");

    w.hc.terminals.delete("t1");
    delete w.hc.knobs.killError;
    expect(await migrate(d, { role: "lead" }, opts())).toBe(3);
    expect(lines.at(-1)).toContain("MIGRATE_ROLLBACK");
    expect(lines.at(-1)).toContain("hc:t9 restored");
    expect(d.store.roles().lead).toEqual({ runtime: "hc", id: "t9" });
    expect(readJournal(d.store.root, "lead")).toBeUndefined();
    expect(w.hc.terminals.has("t9")).toBe(true);
  });

  test("a start and its fallback close failing keeps the replacement ref for the retry", async () => {
    const { w, d, opts } = rolesWorld();
    w.hc.knobs.sendError = "unavailable";
    w.hc.knobs.killError = "unavailable";
    await expect(migrate(d, { role: "lead" }, opts({ cwd: "/neutral" }))).rejects.toThrow(
      /output omitted for a redacted launch/,
    );
    const j = readJournal(d.store.root, "lead");
    expect(j?.phase).toBe("opened");
    expect(j?.newRef).toMatchObject({ runtime: "hc", id: "t1" });
    const runs = w.calls.filter((c) => c.cmd === "hc" && c.argv[1] === "run").length;

    w.hc.terminals.set(
      "t1",
      terminal({ status: null, reported: false, foreground: { name: "bash", argv: ["bash"], pid: 2 } }),
    );
    delete w.hc.knobs.sendError;
    delete w.hc.knobs.killError;
    expect(
      await migrate(
        d,
        { role: "lead" },
        opts({
          sleep: async (ms) => {
            w.clock += ms;
          },
        }),
      ),
    ).toBe(3);
    expect(w.calls.filter((c) => c.cmd === "hc" && c.argv[1] === "run").length).toBe(runs);
    expect(readJournal(d.store.root, "lead")).toBeUndefined();
    expect(w.hc.terminals.has("t1")).toBe(false);
  });
});

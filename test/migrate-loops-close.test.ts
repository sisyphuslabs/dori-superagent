import { describe, expect, test } from "bun:test";
import { migrate } from "../src/migrate.ts";
import { readJournal } from "../src/store-journal.ts";
import { terminal } from "./fake-hc.ts";
import { rolesWorld } from "./migrate-setup.ts";

describe("loop migrations confirm the old close", () => {
  test("hourly-loop keeps a switched journal until the old loop is gone", async () => {
    const { w, d, lines, opts } = rolesWorld();
    w.hc.terminals.set("t9", terminal());
    d.store.setRole("hourly-loop", { runtime: "hc", id: "t9" });
    w.hc.knobs.killError = "unavailable";
    expect(await migrate(d, { role: "hourly-loop" }, opts({ cwd: "/neutral" }))).toBe(3);
    expect(lines[0]).toContain("MIGRATE_INCOMPLETE");
    expect(readJournal(d.store.root, "hourly-loop")?.phase).toBe("switched");

    delete w.hc.knobs.killError;
    expect(await migrate(d, { role: "hourly-loop" }, opts())).toBe(0);
    expect(lines.at(-1)).toContain("MIGRATED hourly-loop hc:t9 -> hc:t1");
    expect(readJournal(d.store.root, "hourly-loop")).toBeUndefined();
  });

  test("duty-loop does not open a replacement while the old loop is still live", async () => {
    const { w, d, lines, opts } = rolesWorld();
    w.hc.terminals.set("t9", terminal());
    d.store.setRole("duty-loop", { runtime: "hc", id: "t9" });
    w.hc.knobs.killError = "unavailable";
    expect(await migrate(d, { role: "duty-loop" }, opts({ cwd: "/neutral" }))).toBe(3);
    expect(lines[0]).toContain("MIGRATE_INCOMPLETE");
    expect(readJournal(d.store.root, "duty-loop")?.phase).toBe("hold");
    expect(w.hc.terminals.size).toBe(1);

    delete w.hc.knobs.killError;
    expect(await migrate(d, { role: "duty-loop" }, opts())).toBe(0);
    expect(lines.at(-1)).toContain("MIGRATED duty-loop hc:t9 -> hc:t1");
    expect(readJournal(d.store.root, "duty-loop")).toBeUndefined();
  });
});

import { describe, expect, test } from "bun:test";
import { renameSync, writeFileSync } from "node:fs";
import { migrate } from "../src/migrate.ts";
import { moveBack, moveInbox } from "../src/migrate-inbox.ts";
import { refText } from "../src/refs.ts";
import { migrating, readJournal, writeJournal } from "../src/store-journal.ts";
import { terminal } from "./fake-hc.ts";
import { href } from "./fake.ts";
import { rolesWorld } from "./migrate-setup.ts";

const T9 = { runtime: "hc", id: "t9" } as const;
const T1 = { runtime: "hc", id: "t1" } as const;
const shell = () => terminal({ status: null, reported: false, foreground: { name: "bash", argv: ["bash"], pid: 2 } });

describe("durable rollback and replacement health", () => {
  test("a rollback journal replays inbox and role restoration before cleanup", async () => {
    const { w, d, opts } = rolesWorld();
    w.hc.terminals.set("t9", terminal());
    w.hc.terminals.set("t1", terminal());
    d.store.setRole("lead", T1);
    d.store.enqueue(T9, { at: w.clock, from: "cli", text: "hello" });
    await moveInbox(d, T9, T1, opts());
    writeJournal(d.store.root, {
      name: "lead",
      kind: "role",
      phase: "rollback",
      from: T9,
      to: "hc",
      at: 1,
      newRef: T1,
    });

    expect(await migrate(d, { role: "lead" }, opts())).toBe(3);
    expect(refText(d.store.roles().lead!)).toBe("hc:t9");
    expect(d.store.queued(T9).map((m) => m.text)).toEqual(["hello"]);
    expect(w.hc.terminals.has("t1")).toBe(false);
    expect(readJournal(d.store.root, "lead")).toBeUndefined();
  });

  test("a loop terminal that never started is closed and the journal resets to hold", async () => {
    const { w, d, opts } = rolesWorld();
    w.hc.terminals.set("t1", shell());
    writeJournal(d.store.root, {
      name: "hourly-loop",
      kind: "role",
      phase: "opened",
      from: href("w1:p5"),
      to: "hc",
      at: 1,
      newRef: T1,
      started: false,
    });

    expect(await migrate(d, { role: "hourly-loop" }, opts())).toBe(3);
    expect(readJournal(d.store.root, "hourly-loop")?.phase).toBe("hold");
    expect(w.hc.terminals.has("t1")).toBe(false);
    expect(refText(d.store.roles()["hourly-loop"]!)).toBe("w1:p5");
  });

  test("a replayed reverse merge restores messages exactly once", async () => {
    const { w, d, opts } = rolesWorld();
    d.store.enqueue(T9, { at: w.clock, from: "cli", text: "hello" });
    await moveInbox(d, T9, T1, opts());
    d.store.enqueue(T1, { at: w.clock, from: "cli", text: "hello" });
    writeFileSync(`${d.store.inboxPath(T9)}.forward`, "hc:t1\n");
    await moveBack(d, T9, T1, opts());
    expect(d.store.queued(T9).map((m) => m.text)).toEqual(["hello"]);
  });

  test("a loop launch that returns to the shell is rolled back to the working source", async () => {
    const { w, d, opts } = rolesWorld();
    w.hc.terminals.set("t1", shell());
    writeJournal(d.store.root, {
      name: "hourly-loop",
      kind: "role",
      phase: "opened",
      from: href("w1:p5"),
      to: "hc",
      at: 1,
      newRef: T1,
      started: true,
    });

    expect(await migrate(d, { role: "hourly-loop" }, opts())).toBe(3);
    expect(readJournal(d.store.root, "hourly-loop")).toBeUndefined();
    expect(w.hc.terminals.has("t1")).toBe(false);
    expect(refText(d.store.roles()["hourly-loop"]!)).toBe("w1:p5");
  });

  test("a gone duty-loop source resets to a retryable hold and the retry comes up", async () => {
    const { w, d, lines, opts } = rolesWorld();
    w.panes.delete("w1:p4");
    writeJournal(d.store.root, {
      name: "duty-loop",
      kind: "role",
      phase: "rollback",
      from: href("w1:p4"),
      to: "hc",
      at: 1,
      newRef: T1,
      cwd: "/neutral",
    });

    expect(await migrate(d, { role: "duty-loop" }, opts())).toBe(3);
    expect(readJournal(d.store.root, "duty-loop")?.phase).toBe("hold");
    expect(await migrate(d, { role: "duty-loop" }, opts())).toBe(0);
    expect(readJournal(d.store.root, "duty-loop")).toBeUndefined();
    expect(lines.at(-1)).toContain("MIGRATED duty-loop w1:p4 -> hc:t1");
  });

  test("missing model evidence keeps both sessions instead of closing a healthy replacement", async () => {
    const { w, d, lines, opts } = rolesWorld();
    w.hc.terminals.set("t9", terminal());
    const t1 = terminal({ foreground: { name: "omo", argv: ["omo", "--model", "m"], pid: 4243 } });
    w.hc.terminals.set("t1", t1);
    d.store.setRole("lead", T1);
    writeJournal(d.store.root, {
      name: "lead",
      kind: "role",
      phase: "switched",
      from: T9,
      to: "hc",
      at: 1,
      newRef: T1,
      requireModel: "m",
    });

    t1.foreground = null;
    expect(await migrate(d, { role: "lead" }, opts())).toBe(3);
    expect(lines.at(-1)).toContain("model evidence is missing");
    expect(w.hc.terminals.has("t9")).toBe(true);
    expect(w.hc.terminals.has("t1")).toBe(true);
    expect(readJournal(d.store.root, "lead")?.phase).toBe("switched");

    t1.foreground = { name: "omo", argv: ["omo", "--model", "m"], pid: 4243 };
    expect(await migrate(d, { role: "lead" }, opts())).toBe(0);
    expect(lines.at(-1)).toContain("MIGRATED lead hc:t9 -> hc:t1");
  });

  test("a transient probe failure closes neither session and keeps the journal", async () => {
    const { w, d, lines, opts } = rolesWorld();
    w.hc.terminals.set("t9", terminal());
    d.store.setRole("lead", T9);
    w.hc.knobs.killError = "unavailable";
    expect(await migrate(d, { role: "lead" }, opts({ cwd: "/neutral" }))).toBe(3);
    expect(readJournal(d.store.root, "lead")?.phase).toBe("switched");

    w.hc.knobs.getError = "unavailable";
    expect(await migrate(d, { role: "lead" }, opts())).toBe(3);
    expect(lines.at(-1)).toContain("health is unknown");
    expect(w.hc.terminals.has("t9")).toBe(true);
    expect(w.hc.terminals.has("t1")).toBe(true);
    expect(readJournal(d.store.root, "lead")?.phase).toBe("switched");

    delete w.hc.knobs.getError;
    delete w.hc.knobs.killError;
    expect(await migrate(d, { role: "lead" }, opts())).toBe(0);
    expect(lines.at(-1)).toContain("MIGRATED lead hc:t9 -> hc:t1");
  });

  test("rollback intent holds both inboxes until the source is restored", () => {
    const { d } = rolesWorld();
    const base = {
      name: "lead",
      kind: "role" as const,
      phase: "rollback" as const,
      from: T9,
      to: "hc" as const,
      at: 1,
      newRef: T1,
    };
    writeJournal(d.store.root, { ...base, restored: false });
    expect(migrating(d.store.root, T9)).toBe(true);
    expect(migrating(d.store.root, T1)).toBe(true);
    writeJournal(d.store.root, { ...base, restored: true });
    expect(migrating(d.store.root, T9)).toBe(false);
    expect(migrating(d.store.root, T1)).toBe(true);
  });

  test("a gone source recovers the replacement inbox before resetting to hold", async () => {
    const { w, d, opts } = rolesWorld();
    w.hc.terminals.set("t1", terminal());
    d.store.setRole("lead", T1);
    d.store.enqueue(T9, { at: w.clock, from: "cli", text: "hello" });
    await moveInbox(d, T9, T1, opts());
    writeJournal(d.store.root, {
      name: "lead",
      kind: "role",
      phase: "rollback",
      from: T9,
      to: "hc",
      at: 1,
      newRef: T1,
      restored: false,
      cwd: "/neutral",
    });

    expect(await migrate(d, { role: "lead" }, opts())).toBe(3);
    expect(d.store.queued(T9).map((m) => m.text)).toEqual(["hello"]);
    expect(refText(d.store.roles().lead!)).toBe("hc:t9");
    expect(readJournal(d.store.root, "lead")?.phase).toBe("hold");
    expect(w.hc.terminals.has("t1")).toBe(false);

    w.hc.terminals.set("t9", terminal());
    expect(await migrate(d, { role: "lead" }, opts())).toBe(0);
    expect(readJournal(d.store.root, "lead")).toBeUndefined();
  });

  test("an interrupted forward merge replays its .merging artifact", async () => {
    const { w, d, opts } = rolesWorld();
    d.store.enqueue(T9, { at: w.clock, from: "cli", text: "hello" });
    renameSync(d.store.inboxPath(T9), `${d.store.inboxPath(T9)}.merging`);
    writeFileSync(`${d.store.inboxPath(T9)}.forward`, "hc:t1\n");
    await moveBack(d, T9, T1, opts());
    expect(d.store.queued(T9).map((m) => m.text)).toEqual(["hello"]);
  });

  test("an inconclusive initial verification keeps the opened journal and both sessions", async () => {
    const { w, d, lines, opts } = rolesWorld();
    w.hc.knobs.getError = "unavailable";
    expect(await migrate(d, { role: "lead" }, opts({ cwd: "/neutral" }))).toBe(3);
    expect(readJournal(d.store.root, "lead")?.phase).toBe("opened");
    expect(lines.at(-1)).toContain("probe failed for 3 min");
    expect(w.hc.terminals.has("t1")).toBe(true);

    delete w.hc.knobs.getError;
    expect(await migrate(d, { role: "lead" }, opts())).toBe(0);
    expect(lines.at(-1)).toContain("MIGRATED lead w1:p1 -> hc:t1");
  });

  test("a failed first loop lookup is retried within the startup window", async () => {
    const { w, d, lines, opts } = rolesWorld();
    w.hc.knobs.getErrorOnce = "unavailable";
    expect(await migrate(d, { role: "hourly-loop" }, opts({ cwd: "/neutral" }))).toBe(0);
    expect(lines.at(-1)).toContain("MIGRATED hourly-loop w1:p5 -> hc:t1");
  });
});

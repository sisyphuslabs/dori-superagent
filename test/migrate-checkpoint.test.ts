import { expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { migrate } from "../src/migrate.ts";
import { readJournal } from "../src/store-journal.ts";
import { migrateWorld, msg, OLD } from "./migrate-setup.ts";

async function expectDeferred({ w, d, lines, opts }: ReturnType<typeof migrateWorld>, reason: string) {
  const original = d.store.lane("k");
  const pending = [msg("still pending", 1)];
  d.store.saveInbox(OLD, pending);
  expect(await migrate(d, { lane: "k" }, opts())).toBe(0);
  expect(lines).toEqual(["DEFERRED k " + reason]);
  expect(d.store.lane("k")).toEqual(original);
  expect(readJournal(d.store.root, "k")).toBeUndefined();
  expect(w.panes.has(OLD.id)).toBe(true);
  expect(w.hc.terminals.size).toBe(0);
  expect(d.store.queued(OLD)).toEqual(pending);
  expect(readdirSync(join(d.store.root, "briefs")).filter((f) => f.includes(".migrate-"))).toEqual([]);
}

test("checkpoint refused after the initial probe leaves the original session in place", async () => {
  const world = migrateWorld();
  world.d.runtimes.for(OLD).deliver = async () => ({ kind: "not-ready", status: "working" });
  await expectDeferred(world, "checkpoint not-ready");
});

test("ambiguous checkpoint delivery does not become success on the next idle probe", async () => {
  const world = migrateWorld();
  world.w.promptFails.set(OLD.id, "timeout after submission");
  await expectDeferred(world, "checkpoint ambiguous");
  expect(world.w.calls.filter((c) => c.argv.includes("prompt"))).toHaveLength(1);
});

test("checkpoint text still in the terminal input does not authorize a swap", async () => {
  const world = migrateWorld();
  world.w.promptFails.set(OLD.id, "agent_not_ready");
  world.w.keyFails = 100;
  await expectDeferred(world, "checkpoint typed");
  expect(world.w.calls.filter((c) => c.argv.includes("send-text"))).toHaveLength(1);
});

for (const status of ["blocked", "unknown", "error"] as const) {
  test("agent already " + status + " receives no checkpoint prompt", async () => {
    const world = migrateWorld();
    world.d.runtimes.for(OLD).probe = async () => ({ status, shellInFront: false });
    await expectDeferred(world, status);
    expect(world.pane.received).toEqual([]);
  });

  test("agent becomes " + status + " while writing a checkpoint", async () => {
    const world = migrateWorld("working");
    world.state.onSleep = () => {
      world.d.runtimes.for(OLD).probe = async () => ({ status, shellInFront: false });
    };
    await expectDeferred(world, status);
    expect(world.pane.received).toHaveLength(1);
  });
}

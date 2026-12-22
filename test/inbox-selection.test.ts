import { expect, test } from "bun:test";
import { main } from "../src/cli.ts";
import { flushInbox, send } from "../src/inbox.ts";
import { sendToShell } from "../src/inbox-held.ts";
import { migrate } from "../src/migrate.ts";
import { migrateWorld, OLD } from "./migrate-setup.ts";
import { href } from "./fake.ts";
import { captureIo, NOT_READY, setup } from "./inbox-setup.ts";

const ref = href("w1:p2");
const message = (text: string, held = true) => ({
  at: 10,
  from: "cli",
  text,
  ...(held ? { attempt: { at: 20, state: "ambiguous" as const } } : {}),
});

async function listed(s: ReturnType<typeof setup>, row: number, target = ref.id) {
  const { out } = await captureIo(() => main(["inbox", "list", target], s.d));
  return out.split("\n")[row - 1]!.split(" ")[0]!;
}

for (const action of ["ack", "resend", "drop"]) {
  test(action + " refuses a shifted selection after another process removes the first entry", async () => {
    const s = setup();
    const prefix = "x".repeat(60);
    const remaining = [message(prefix + "B", action !== "drop"), message(prefix + "C", action !== "drop")];
    s.d.store.saveInbox(ref, [message("A"), ...remaining]);
    const selected = await listed(s, 2);
    s.d.store.saveInbox(ref, remaining);
    await expect(main(["inbox", action, ref.id, selected], s.d)).rejects.toThrow(/inbox list/);
    expect(s.d.store.queued(ref)).toEqual(remaining);
    const fresh = await listed(s, 1);
    expect((await captureIo(() => main(["inbox", action, ref.id, fresh], s.d))).code).toBe(0);
    expect(s.d.store.queued(ref)).toEqual(
      action === "resend" ? [message(prefix + "B", false), remaining[1]!] : [remaining[1]!],
    );
  });
}

test("a stale selection cannot be used on a different pane with the same messages", async () => {
  const s = setup();
  const other = href("w1:p3");
  s.w.addPane(other.id, "idle");
  for (const pane of [ref, other]) s.d.store.saveInbox(pane, [message("same")]);
  s.d.store.setRole("duty", ref);
  const selected = await listed(s, 1, "duty");
  s.d.store.setRole("duty", other);
  await expect(main(["inbox", "ack", "duty", selected], s.d)).rejects.toThrow(/inbox list/);
  expect(s.d.store.queued(other)).toEqual([message("same")]);
});

test("the same entry held again needs a new selection, and a bare index cannot settle it", async () => {
  const s = setup();
  s.d.store.saveInbox(ref, [message("same")]);
  const selected = await listed(s, 1);
  const retried = { ...message("same"), attempt: { at: 30, state: "ambiguous" as const } };
  s.d.store.saveInbox(ref, [retried]);
  for (const stale of [selected, "1"])
    await expect(main(["inbox", "ack", ref.id, stale], s.d)).rejects.toThrow(/inbox list/);
  expect(s.d.store.queued(ref)).toEqual([retried]);
});

test("a flush cannot remove an already held duplicate instead of the delivered entry", async () => {
  const s = setup();
  s.d.store.saveInbox(ref, [message("same"), message("same", false)]);
  expect(await flushInbox(s.d, ref)).toBe("delivered");
  expect(s.d.store.queued(ref)).toEqual([message("same")]);
  expect(await flushInbox(s.d, ref)).toBe("held");
  expect(s.pane.received).toEqual(["same"]);
});

for (const batch of [[{}], [{ agent: "pi", pgid: 101 }, {}], [{ agent: "pi" }, { agent: "other" }]]) {
  test("hold typed text without a single recorded recipient " + JSON.stringify(batch), async () => {
    const s = setup();
    s.d.store.saveInbox(
      ref,
      batch.map((identity, i) => ({
        ...message("typed-" + String(i), false),
        attempt: { at: 20, state: "typed", ...identity },
      })),
    );
    expect(await flushInbox(s.d, ref)).toBe("held");
    expect(await flushInbox(s.d, ref)).toBe("held");
    expect(s.d.store.queued(ref).every((m) => m.attempt?.state === "ambiguous")).toBe(true);
    expect(s.count(ref.id, "pane", "send-keys")).toBe(0);
    expect(s.notices()).toHaveLength(1);
  });
}

const anonymous = { at: 1, from: "cli", text: "legacy", attempt: { at: 2, state: "typed" as const } };

test("a later flush or send cannot submit unresolved legacy input", async () => {
  const s = setup();
  s.w.promptFails.set(ref.id, NOT_READY);
  s.d.store.saveInbox(ref, [anonymous, message("queued", false)]);
  await flushInbox(s.d, ref);
  await flushInbox(s.d, ref);
  expect(await send(s.d, ref.id, "later", "cli")).toBe("QUEUED");
  expect(s.count(ref.id, "pane", "send-text")).toBe(0);
  expect(s.count(ref.id, "pane", "send-keys")).toBe(0);
  expect(s.notices()).toHaveLength(1);
  expect(s.d.store.queued(ref).map((m) => m.text)).toEqual(["legacy", "queued", "later"]);
  const chosen = await listed(s, 1);
  await captureIo(() => main(["inbox", "ack", ref.id, chosen], s.d));
  expect(await flushInbox(s.d, ref)).toBe("delivered");
  expect(s.count(ref.id, "pane", "send-keys")).toBe(1);
});

test("an explicit shell send does not submit unknown input already in the pane", async () => {
  const s = setup();
  s.pane.status = "shell";
  s.d.store.saveInbox(ref, [anonymous]);
  await expect(sendToShell(s.d, ref.id, "new", "cli")).rejects.toThrow(/input/);
  expect(s.count(ref.id, "pane", "send-keys")).toBe(0);
});

test("checkpoint requests defer while a pane contains anonymous input", async () => {
  const { d, opts, lines, pane } = migrateWorld();
  d.store.saveInbox(OLD, [anonymous]);
  await migrate(d, { lane: "k" }, opts());
  expect(lines).toEqual(["DEFERRED k blocked"]);
  expect(pane.received).toHaveLength(0);
});

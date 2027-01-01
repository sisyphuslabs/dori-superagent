import { expect, test } from "bun:test";
import { main } from "../src/cli.ts";
import { flushInbox } from "../src/inbox.ts";
import { Store } from "../src/store.ts";
import { href } from "./fake.ts";
import { captureIo, setup } from "./inbox-setup.ts";

const ref = href("w1:p2");
const entry = { at: 1, from: "cli", text: "original" };
const later = { at: 2, from: "cli", text: "added during settlement" };

// Run an independent writer in the exact gap between the final read and the save.
function concurrentWriter(store: Store) {
  const other = new Store(store.root);
  const save = store.saveInbox.bind(store);
  let once = true;
  store.saveInbox = (...args) => {
    if (once) {
      once = false;
      other.enqueue(ref, later);
    }
    save(...args);
  };
}

test("settling a delivered batch preserves an append made after its final read", async () => {
  const s = setup();
  s.d.store.enqueue(ref, entry);
  concurrentWriter(s.d.store);
  expect(await flushInbox(s.d, ref)).toBe("delivered");
  expect(s.d.store.queued(ref)).toEqual([later]);
  expect(await flushInbox(s.d, ref)).toBe("delivered");
  expect(s.pane.received).toEqual([entry.text, later.text]);
});

test("an append concurrent with delivery keeps both the held twin and the new suffix", async () => {
  const s = setup();
  const held = { ...entry, attempt: { state: "ambiguous" as const, at: 3 } };
  s.d.store.enqueue(ref, held);
  s.d.store.enqueue(ref, entry);
  concurrentWriter(s.d.store);
  expect(await flushInbox(s.d, ref)).toBe("delivered");
  expect(s.pane.received).toEqual([entry.text]);
  expect(s.d.store.queued(ref)).toEqual([held, later]);
});

for (const action of ["ack", "resend", "drop", "drop-all"]) {
  test(action + " preserves a concurrent append outside the selected snapshot", async () => {
    const s = setup();
    const held = { ...entry, attempt: { state: "ambiguous" as const, at: 3 } };
    s.d.store.enqueue(ref, action.startsWith("drop") ? entry : held);
    const list = await captureIo(() => main(["inbox", "list", ref.id], s.d));
    const selector = list.out.split(" ")[0]!;
    concurrentWriter(s.d.store);
    const args = action === "drop-all" ? ["drop", ref.id, "--all"] : [action, ref.id, selector];
    const result = await captureIo(() => main(["inbox", ...args], s.d));
    expect(result.code).toBe(0);
    expect(s.d.store.queued(ref)).toEqual(action === "resend" ? [entry, later] : [later]);
  });
}

test("a changed prefix cannot be overwritten, and a refused writer releases the reservation", () => {
  const s = setup();
  s.d.store.enqueue(ref, entry);
  const before = s.d.store.queued(ref);
  const other = new Store(s.d.store.root);
  other.saveInbox(ref, [later]);
  expect(() => s.d.store.saveInbox(ref, [], before)).toThrow(/inbox changed/);
  expect(other.queued(ref)).toEqual([later]);
  s.d.store.enqueue(ref, entry);
  expect(other.queued(ref)).toEqual([later, entry]);
});

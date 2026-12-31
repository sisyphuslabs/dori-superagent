import { expect, test } from "bun:test";
import { appendFileSync } from "node:fs";
import { flushInbox } from "../src/inbox.ts";
import { href } from "./fake.ts";
import { setup } from "./inbox-setup.ts";

const pane = href("w1:p2");

for (const [what, tail] of [
  ["a record cut off mid-write", '{"at":2,"from":"cli","te'],
  ["the zeros a power cut leaves", "\0\0\0\0"],
] as const)
  test(`${what} costs only itself: messages before and after it are delivered, and no other inbox stops`, async () => {
    const s = setup();
    s.d.store.enqueue(pane, { at: 1, from: "cli", text: "before" });
    appendFileSync(s.d.store.inboxPath(pane), tail);
    s.d.store.enqueue(pane, { at: 3, from: "cli", text: "after" });
    expect(s.d.store.queued(pane).map((m) => m.text)).toEqual(["before", "after"]);
    expect(s.d.store.inboxPanes()).toEqual([pane]);
    expect(await flushInbox(s.d, pane)).toBe("delivered");
    expect(s.pane.received.join("\n")).toContain("after");
    expect(s.d.store.queued(pane)).toEqual([]);
  });

test("a whole message an older version wrote behind a power cut's zeros is an error, never dropped", () => {
  const s = setup();
  appendFileSync(s.d.store.inboxPath(pane), '\0\0{"at":3,"from":"cli","text":"kept"}\n');
  expect(() => s.d.store.queued(pane)).toThrow(`${s.d.store.inboxPath(pane)}:1: `);
});

test("a line that never was a record is still an error", () => {
  const s = setup();
  appendFileSync(s.d.store.inboxPath(pane), "not a record\n");
  expect(() => s.d.store.queued(pane)).toThrow(`${s.d.store.inboxPath(pane)}:1: `);
});

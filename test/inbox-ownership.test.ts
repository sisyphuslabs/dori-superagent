import { expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { flushInbox } from "../src/inbox.ts";
import { takeInboxLock } from "../src/inbox-lock.ts";
import { href } from "./fake.ts";
import { setup } from "./inbox-setup.ts";

const pane = href("w1:p2");

test("a reused PID cannot keep a dead flush alive, and the queue drains once", async () => {
  const s = setup();
  const path = s.d.store.inboxPath(pane) + ".lock";
  s.d.store.enqueue(pane, { at: 1, from: "cli", text: "once" });
  writeFileSync(path, JSON.stringify({ pid: process.pid, host: hostname(), at: s.w.clock, guard: "sqlite-v1" }));
  expect(await flushInbox(s.d, pane)).toBe("delivered");
  expect(await flushInbox(s.d, pane)).toBe("delivered");
  expect(s.pane.received).toEqual(["once"]);
  expect(existsSync(path)).toBe(false);
});

test("a missing marker during takeover cannot admit another holder", () => {
  const s = setup();
  const path = s.d.store.inboxPath(pane) + ".lock";
  const release = takeInboxLock(path, 1)!;
  try {
    rmSync(path);
    expect(takeInboxLock(path, 2)).toBeUndefined();
  } finally {
    release();
  }
  const next = takeInboxLock(path, 2)!;
  expect(next).toBeFunction();
  next();
});

test("a late release cannot delete a successor at the same PID and time", () => {
  const s = setup();
  const path = s.d.store.inboxPath(pane) + ".lock";
  const release = takeInboxLock(path, 1)!;
  release();
  const next = takeInboxLock(path, 1)!;
  try {
    const marker = readFileSync(path, "utf8");
    release();
    expect(readFileSync(path, "utf8")).toBe(marker);
    expect(takeInboxLock(path, 1)).toBeUndefined();
  } finally {
    next();
  }
});

test("the OS releases a killed writer, without waiting for its marker to age", async () => {
  const s = setup();
  const path = s.d.store.inboxPath(pane) + ".lock";
  const module = join(import.meta.dir, "../src/inbox-lock.ts");
  const code = `import { takeInboxLock } from ${JSON.stringify(module)};
    const release = takeInboxLock(${JSON.stringify(path)}, 1);
    if (!release) process.exit(1);
    console.log("locked");
    await Bun.sleep(30000);
    release();`;
  const child = Bun.spawn([process.execPath, "-e", code], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  try {
    const first = await child.stdout.getReader().read();
    expect(new TextDecoder().decode(first.value)).toContain("locked");
    expect(takeInboxLock(path, 999999)).toBeUndefined();
  } finally {
    child.kill("SIGKILL");
    await child.exited;
  }
  const after = takeInboxLock(path, 2);
  expect(after).toBeFunction();
  after?.();
});

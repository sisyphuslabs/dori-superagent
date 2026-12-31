import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { underLock } from "../src/heavy-lock.ts";
import { ThreadLedger } from "../src/messenger/thread-ledger.ts";
import { withState } from "./fakes.ts";

const state = withState();
const fileOf = (name: string) => join(state.dir, `${name}.json`);

test("a ledger with no file yet holds no threads, and its first record makes the file", async () => {
  const file = fileOf("fresh");
  const ledger = new ThreadLedger(file);
  expect(await ledger.list()).toEqual([]);
  await ledger.record("C1", "1000.000100", "1000.000100");
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual([
    { channel: "C1", rootTs: "1000.000100", seenTs: "1000.000100" },
  ]);
});

test("a thread another process recorded is read on the next look", async () => {
  const file = fileOf("another-process");
  const watch = new ThreadLedger(file);
  await watch.record("C1", "1000.000100", "1000.000100");
  // Every `dori send` is its own process with its own ledger over the same file.
  await new ThreadLedger(file).record("C1", "2000.000100", "2000.000100");
  expect((await watch.list()).map((t) => t.rootTs)).toEqual(["1000.000100", "2000.000100"]);
});

test("a thread this ledger read further is not rewound by a file that lags behind", async () => {
  const file = fileOf("lagging-file");
  const watch = new ThreadLedger(file);
  await watch.record("C1", "1000.000100", "1000.000100");
  await watch.markSeen("C1", "1000.000100", "1500.000100");
  // A sender that loaded the file before the watch read the thread saves what it loaded.
  writeFileSync(file, JSON.stringify([{ channel: "C1", rootTs: "1000.000100", seenTs: "1000.000100" }]));
  expect(await watch.list()).toEqual([{ channel: "C1", rootTs: "1000.000100", seenTs: "1500.000100" }]);
});

test("a thread recorded while another writer is between its read and its write is kept", async () => {
  const file = fileOf("together");
  let recorded: Promise<void> | undefined;
  await underLock(state.dir, async () => {
    // The other writer has read an empty file. Without the lock this record lands now and is overwritten below.
    recorded = new ThreadLedger(file).record("C2", "2000.000100", "2000.000100");
    await Promise.race([recorded, Bun.sleep(300)]);
    writeFileSync(file, JSON.stringify([{ channel: "C1", rootTs: "1000.000100", seenTs: "1000.000100" }]));
  });
  await recorded;
  expect((await new ThreadLedger(file).list()).map((t) => t.channel)).toEqual(["C1", "C2"]);
});

test("a lock file that cannot be opened does not lose the record of a message already posted", async () => {
  mkdirSync(join(state.dir, "no-lock", ".lock"), { recursive: true });
  const ledger = new ThreadLedger(fileOf("no-lock/ledger"));
  await ledger.record("C1", "1000.000100", "1000.000100");
  expect(await ledger.list()).toHaveLength(1);
});

test("a post from another process leaves the replies before it unread", async () => {
  const file = fileOf("post-before-read");
  const watch = new ThreadLedger(file);
  await watch.record("C1", "1000.000100", "1000.000100");
  await new ThreadLedger(file).record("C1", "1000.000100", "1200.000100");
  expect(await watch.list()).toEqual([{ channel: "C1", rootTs: "1000.000100", seenTs: "1000.000100" }]);
});

test("a thread that is dropped while another writer is between its read and its write stays dropped, and the new one stays", async () => {
  const file = fileOf("forget");
  const thread = (n: number) => ({ channel: `C${n}`, rootTs: `${n}000.000100`, seenTs: `${n}000.000100` });
  writeFileSync(file, JSON.stringify([thread(1)]));
  let dropped: Promise<void> | undefined;
  await underLock(state.dir, async () => {
    // The other writer has read the file with C1 and adds C2.
    dropped = new ThreadLedger(file).forget("C1", "1000.000100");
    await Promise.race([dropped, Bun.sleep(300)]);
    writeFileSync(file, JSON.stringify([thread(1), thread(2)]));
  });
  await dropped;
  expect((await new ThreadLedger(file).list()).map((t) => t.channel)).toEqual(["C2"]);
});

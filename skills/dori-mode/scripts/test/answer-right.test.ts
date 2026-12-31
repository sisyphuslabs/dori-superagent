import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AnswerRight } from "../src/answer-right.ts";
import { settledBy } from "../src/cli-right.ts";
import { machineId, machineName } from "../src/machine-name.ts";
import type { Http } from "../src/messenger/http.ts";
import { Slack } from "../src/messenger/slack.ts";
import type { Clock } from "../src/run.ts";

const settled = async () => true;
let looked = 0;
/** Goes on with every look, so no two moves share a time. Sleeps end at once: only a lock that is not free sleeps. */
const clock: Clock = { now: () => Date.now() + ++looked, sleep: async () => {} };
let root: string;
let old: AnswerRight, next: AnswerRight;

const on = (machine: string, at = clock): AnswerRight => new AnswerRight(join(root, machine), machine, at);

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "right-"));
  [old, next] = [on("old"), on("next")];
  await old.takeAlone();
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

/** Slack through one machine; `posted` holds what reached it, and a post is answered when `answer` settles. */
const slackOf = (right: AnswerRight | undefined, posted: string[], answer: Promise<void> = Promise.resolve()) => {
  const http: Http = async ({ url, body }) => {
    posted.push(`${url.split("/").at(-1)} ${String(body)}`);
    await answer;
    return { status: 200, headers: {}, body: '{"ok":true,"channel":"C1","ts":"1.1"}' };
  };
  return new Slack(http, clock, { token: "xoxb-made-up" }, undefined, undefined, right);
};

test("a machine without the right reads but writes nothing, by whatever method", async () => {
  const posted: string[] = [];
  const slack = slackOf(next, posted);
  for (const write of [
    () => slack.post("C1", "hello"),
    () => slack.edit("C1", "1.1", "hello"),
    () => slack.setPresence("auto"),
    () => slack.upload("C1", "a", new Uint8Array(1)),
    () => slack.call("reactions.add", {}),
  ])
    await expect(write()).rejects.toThrow("NO_ANSWER_RIGHT");
  expect(posted).toEqual([]);
  await slack.call("auth.test", {});
  expect(posted).toHaveLength(1);
  await slackOf(old, posted).post("C1", "hello");
  await slackOf(undefined, posted).post("C1", "hello");
  expect(posted).toHaveLength(3);
});

test("the right leaves only after the post that is under way, and no post starts in between", async () => {
  const posted: string[] = [];
  const answer = Promise.withResolvers<void>();
  const waiting = Promise.withResolvers<void>();
  // The first sleep is the hand-over's: it found the post under way.
  const giver = on("old", {
    now: Date.now,
    sleep: () => {
      waiting.resolve();
      return answer.promise;
    },
  });
  const slack = slackOf(old, posted, answer.promise);
  const sending = slack.post("C1", "the last answer");
  let given = false;
  const giving = giver.give("next", settled, 0).finally(() => {
    given = true;
  });
  await waiting.promise;
  await expect(slack.post("C1", "too late")).rejects.toThrow("NO_ANSWER_RIGHT");
  expect([given, posted.length]).toEqual([false, 1]);
  answer.resolve();
  await sending;
  await next.take(await giving);
  expect(posted).toHaveLength(1);
  expect([old.holds(), next.holds()]).toEqual([false, true]);
});

test("the next machine reads on from where the old one stopped, and waits without touching its place until then", async () => {
  const threads = [{ channel: "C1", rootTs: "1.0", seenTs: "5.0" }];
  writeFileSync(join(root, "old", "slack-threads.json"), JSON.stringify(threads));
  let polls = 0;
  const poll = async () => void polls++;
  expect([await next.read(poll), await old.read(poll), polls]).toEqual(["waiting", "read", 1]);
  // While the lead finishes what it read, nothing more is read.
  const handover = await old.give("next", async () => (await old.read(poll)) === "handing over", 1000);
  await next.take(handover);
  expect(JSON.parse(readFileSync(join(root, "next", "slack-threads.json"), "utf8"))).toEqual(threads);
  expect([await old.read(poll), await next.read(poll), polls]).toEqual(["waiting", "read", 2]);
});

test("a lead that does not finish in time keeps the right and reads on", async () => {
  let now = 0;
  const giver = on("old", { ...clock, now: () => now });
  const busy = async () => {
    now += 10;
    return false;
  };
  await expect(giver.give("next", busy, 20)).rejects.toThrow("nothing changed");
  expect(await giver.read(async () => {})).toBe("read");
});

test("a hand-over that was cut off is made again; a used, foreign or old one is refused", async () => {
  const handover = await old.give("next", settled, 0);
  expect(await old.give("next", settled, 0)).toEqual(handover);
  await expect(old.give("third", settled, 0)).rejects.toThrow("already went to next");
  await expect(on("third").take(handover)).rejects.toThrow("not for this machine");
  await next.take(handover);
  await next.take(handover);
  const back = await next.give("old", settled, 0);
  await expect(next.take(handover)).rejects.toThrow("old one");
  await old.take(back);
  expect([old.holds(), next.holds()]).toEqual([true, false]);
});

test("a machine that comes back after its right was taken drops it, and can be given it again", async () => {
  await next.takeAlone();
  await old.drop();
  expect(old.holds()).toBe(false);
  await old.take(await next.give("old", settled, 0));
  expect([old.holds(), next.holds()]).toEqual([true, false]);
});

test("an unreadable right file refuses the write, and a machine without an id has no name", async () => {
  writeFileSync(join(root, "old", "answer-right.json"), "{");
  const posted: string[] = [];
  await expect(slackOf(old, posted).post("C1", "hello")).rejects.toThrow();
  expect(posted).toEqual([]);
  expect(() => machineName("\n")).toThrow("no id of its own");
});

test("a second hand-over is refused while one runs, and one that waited cannot bring the right back", async () => {
  const asked = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<boolean>();
  const waits = () => {
    asked.resolve();
    return answer.promise;
  };
  const giving = old.give("next", waits, 0);
  await asked.promise;
  await expect(old.give("third", settled, 0)).rejects.toThrow("not free");
  // The other machine is made to answer while this one still waits for its lead.
  await old.drop();
  await next.takeAlone();
  answer.resolve(false);
  await expect(giving).rejects.toThrow("changed by another command");
  expect([old.holds(), next.holds()]).toEqual([false, true]);
});

test("a machine that slept until reading went on keeps the right", async () => {
  let now = 0;
  const giver = on("old", { ...clock, now: () => now });
  const sleeps = async () => {
    now += 3_600_000;
    return true;
  };
  await expect(giver.give("next", sleeps, 1000)).rejects.toThrow("slept");
  expect(old.holds()).toBe(true);
});

test("a file system without a working lock refuses the write instead of hanging", async () => {
  const broken = new AnswerRight(join(root, "old"), "old", clock, () => -1);
  const posted: string[] = [];
  await expect(slackOf(broken, posted).post("C1", "hello")).rejects.toThrow("not free");
  expect(posted).toEqual([]);
});

test("a hand-over that was never used is refused once the other machine was told to drop it", async () => {
  const unused = await old.give("next", settled, 0);
  expect(await old.takeAlone()).toBe("next");
  await next.drop();
  await expect(next.take(unused)).rejects.toThrow("old one");
  expect([old.holds(), next.holds()]).toEqual([true, false]);
  await next.take(await old.give("next", settled, 0));
  expect([old.holds(), next.holds()]).toEqual([false, true]);
});

test("the lead has finished only when two looks in a row find it idle", async () => {
  const looks = async (...seen: boolean[]) => [
    await settledBy(async () => seen.shift() ?? false, clock)(),
    seen.length,
  ];
  expect(await looks(false, true)).toEqual([false, 1]);
  expect(await looks(true, false)).toEqual([false, 0]);
  expect(await looks(true, true)).toEqual([true, 0]);
});

test("when a person looks, the reading stops first and the word counts only while it has", async () => {
  let now = 0;
  const giver = on("old", { ...clock, now: () => now });
  const looked = () => giver.give("next", "a person looks", 1000);
  const printed = Promise.withResolvers<void>();
  const polling = giver.read(() => printed.promise);
  const first = looked();
  printed.resolve(); // the last poll prints a reply while the person has already looked
  await polling;
  await expect(first).rejects.toThrow("NOT_YET reading has stopped for 61 seconds");
  expect([await giver.read(async () => {}), old.holds()]).toEqual(["handing over", true]);
  now = 61_000; // too late: reading has gone on
  await expect(looked()).rejects.toThrow("NOT_YET");
  expect((await looked()).to).toBe("next");
  expect(old.holds()).toBe(false);
});

test("a lead that cannot be looked at leaves everything as it was", async () => {
  const blind = async () => {
    throw new Error("herdr is not there");
  };
  await expect(old.give("next", blind, 0)).rejects.toThrow("cannot see the lead (herdr is not there); nothing changed");
  expect(await old.read(async () => {})).toBe("read");
});

test.each(["slack-threads.json", "inbound-shown.json"])(
  "a %s that cannot be read stops the hand-over while this machine still answers",
  async (file) => {
    writeFileSync(join(root, "old", file), "[{");
    await expect(old.give("next", settled, 0)).rejects.toThrow("cannot read");
    expect([old.holds(), await old.read(async () => {})]).toEqual([true, "read"]);
  },
);

test("a hand-over that looked by itself is no word of a person", async () => {
  const busy = Promise.withResolvers<boolean>();
  const looking = Promise.withResolvers<void>();
  // Cut off while the lead is busy: the pause stays, and nobody was told to look.
  const look = () => {
    looking.resolve();
    return busy.promise;
  };
  void old.give("next", look, 60_000);
  await looking.promise;
  const after = new AnswerRight(join(root, "old"), "old", clock, () => 0); // the lock of the killed command is free
  await expect(after.give("next", "a person looks", 0)).rejects.toThrow("NOT_YET");
  expect(old.holds()).toBe(true);
});

test.skipIf(process.platform !== "darwin")("a Mac has a name of its own", () => {
  expect(machineName(machineId())).toMatch(/^[0-9a-f]{12}$/);
});

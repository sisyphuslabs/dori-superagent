import { afterAll, expect, test } from "bun:test";
import { join } from "node:path";

import { AnswerRight } from "../src/answer-right.ts";
import { withState } from "./fakes.ts";

const state = withState();
afterAll(() => state.done());

test("no hand-over comes out when this machine took the right back while a post was under way", async () => {
  const answer = Promise.withResolvers<void>();
  const waiting = Promise.withResolvers<void>();
  const folder = join(state.dir, "old");
  const old = new AnswerRight(folder, "old", { now: Date.now, sleep: async () => {} });
  await old.takeAlone();
  // The first sleep is the hand-over's: it found the post under way.
  const sleep = () => {
    waiting.resolve();
    return answer.promise;
  };
  const sending = old.write(() => answer.promise);
  const giving = new AnswerRight(folder, "old", { now: Date.now, sleep }).give("next", async () => true, 0);
  await waiting.promise;
  expect(await old.takeAlone()).toBe("next");
  answer.resolve();
  await sending;
  await expect(giving).rejects.toThrow("changed by another command");
  expect(old.holds()).toBe(true);
});

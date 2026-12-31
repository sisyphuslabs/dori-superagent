import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { AnswerRight } from "../src/answer-right.ts";
import { handedPosts, handoverText, readHandover, saveShown, shownPosts } from "../src/handover.ts";
import { PrintedPosts } from "../src/printed-posts.ts";
import { withState } from "./fakes.ts";

let state: ReturnType<typeof withState>;
beforeEach(() => {
  state = withState();
});
afterEach(() => state.done());

const on = (name: string) => {
  mkdirSync(join(state.dir, name), { recursive: true });
  return new AnswerRight(join(state.dir, name), name, { now: Date.now, sleep: async () => {} });
};
const settled = async () => true;

test("the posts that were printed go along with the right, back and forth, for a day after they were printed", async () => {
  const [old, next] = [on("old"), on("next")];
  const [here, there] = [join(state.dir, "old"), join(state.dir, "next")];
  const now = Date.now();
  await old.takeAlone();
  // An old post that was printed only now counts as well.
  saveShown(
    here,
    new Map([
      ["C1:1.1", now],
      ["C1:2.1", now - 90_000_000],
    ]),
  );
  const file = join(state.dir, "given.json");
  writeFileSync(file, handoverText(await old.give("next", settled, 0)));
  await next.take(readHandover(file));
  expect([handedPosts(there), shownPosts(there)]).toEqual([new Map([["C1:1.1", now]]), new Map([["C1:1.1", now]])]);
  saveShown(there, new Map([...shownPosts(there), ["C1:3.1", now]]));
  await old.take(await next.give("old", settled, 0));
  expect([...handedPosts(here).keys()].toSorted()).toEqual(["C1:1.1", "C1:3.1"]);
});

test("posts that cannot be stored are told, and are stored the next time", () => {
  const warned: string[] = [];
  const folder = join(state.dir, "taken");
  writeFileSync(folder, "a file where the folder should be");
  const printed = new PrintedPosts(folder, (m) => warned.push(m));
  const item = { source: "own-thread", channel: "C1", ts: "5.1", user: "U", text: "x" } as const;
  printed.add([item]);
  expect(warned).toEqual([expect.stringContaining("cannot store which posts were printed")]);
  rmSync(folder);
  printed.add([{ ...item, ts: "6.1" }]);
  expect([...shownPosts(folder).keys()]).toEqual(["C1:5.1", "C1:6.1"]);
});

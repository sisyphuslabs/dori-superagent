import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { FULL_DISK, twoMachines } from "./two-machines.ts";

const { state, machine } = twoMachines();

test("the next machine does not print again what the old one printed, and prints what came later", async () => {
  const [old, next] = [machine("old"), machine("next")];
  const at = Math.floor(Date.now() / 1000);
  const said = (...texts: string[]) =>
    writeFileSync(
      join(state.dir, "said.json"),
      JSON.stringify(texts.map((text, n) => ({ ts: `${at + n}.1`, thread_ts: `${at - 9}.1`, user: "U_OWNER", text }))),
    );
  await old("right", "take", "--alone");
  const place = [{ channel: "C1", rootTs: `${at - 9}.1`, seenTs: `${at - 9}.1` }];
  writeFileSync(join(state.dir, "old", "slack-threads.json"), JSON.stringify(place));
  said("first");
  expect((await old("inbound", "slack")).said).toContain("first");
  const name = /machine=(\S+)/.exec((await next("right")).said)?.[1] ?? "";
  await old("right", "give", name, "--lead-idle");
  const file = /(\S+\.json)/.exec((await old("right", "give", name, "--lead-idle")).said)?.[1] ?? "";
  // The place of the thread is an old one, so only the list of printed posts can tell.
  const given = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...given, read: { ...given.read, threads: place } }));
  await next("right", "take", file);
  said("first", "second");
  const read = (await next("inbound", "slack")).said;
  expect([read.includes("first"), read.includes("second")]).toEqual([false, true]);
});

test("a full disk does not make every poll print the same replies again, in any thread", async () => {
  const at = Math.floor(Date.now() / 1000);
  const texts = ["first", "second", "third"];
  await machine("old")("right", "take", "--alone");
  const roots = texts.map((_, n) => `${at - 9 + n}.1`);
  const places = roots.map((rootTs) => ({ channel: "C1", rootTs, seenTs: rootTs }));
  writeFileSync(join(state.dir, "old", "slack-threads.json"), JSON.stringify(places));
  const said = texts.map((text, n) => ({ ts: `${at + n}.1`, thread_ts: roots[n], user: "U_OWNER", text }));
  writeFileSync(join(state.dir, "said.json"), JSON.stringify(said));
  const proc = machine("old", "required", FULL_DISK).start("inbound", "slack", "--loop", "0.001");
  let out = "";
  const count = (of: RegExp) => [...out.matchAll(of)].length;
  for await (const chunk of proc.stdout) {
    out += new TextDecoder().decode(chunk);
    if (count(/^CALL client\.counts/gm) > 4) break; // one for each poll
  }
  proc.kill();
  expect(texts.map((text) => count(new RegExp(`^INBOUND .*${text}`, "gm")))).toEqual([1, 1, 1]);
  expect(out).toContain("cannot store which posts were printed");
});

test("a hand-over from another version of Dori is refused, and nothing changes", async () => {
  const [old, next] = [machine("old"), machine("next")];
  await old("right", "take", "--alone");
  const name = /machine=(\S+)/.exec((await next("right")).said)?.[1] ?? "";
  await old("right", "give", name, "--lead-idle");
  const given = await old("right", "give", name, "--lead-idle");
  const file = /(\S+\.json)/.exec(given.said)?.[1] ?? "";
  const whole = JSON.parse(readFileSync(file, "utf8"));
  const before = (await next("right")).said;
  const other = join(state.dir, "other.json");
  for (const change of [
    { format: 3 },
    { format: undefined, read: undefined, threads: whole.read?.threads ?? [] },
    { later: 1 },
    { read: { ...whole.read, later: 1 } },
  ]) {
    writeFileSync(other, JSON.stringify({ ...whole, ...change }));
    const { code, said } = await next("right", "take", other);
    expect([code, said.split("\n").length]).toEqual([1, 1]);
    expect(said).toContain("the same version on both machines");
    expect((await next("right")).said).toBe(before);
  }
  expect((await next("right", "take", file)).said).toContain("TAKEN");
});

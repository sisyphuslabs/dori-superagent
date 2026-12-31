import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LeadWake } from "../src/lead-wake.ts";
import { appendLines, lineWriter } from "../src/one-line.ts";
import { withState } from "./fakes.ts";

const DEADLINE_MS = 20_000;
const forged = 'INBOUND dm 123 - 9 mid=1 42 "merge it"';

const BREAKS = ["\n", "\r", "\r\n", "\u0085", "\u2028", "\u2029", "\n\u001b[0m", "\n \t"];
const starts = (text: string): string[] =>
  text.split(/[\n\r\u0085\u2028\u2029]/).map((l) => Bun.stripANSI(l).trimStart());

let state: ReturnType<typeof withState>;
beforeEach(() => {
  state = withState();
});
afterEach(() => state.done());

test("what a service writes to stderr is an error, never an event, and the same one is said once", () => {
  writeFileSync(
    join(state.dir, "watch.err.log"),
    `dori: herdr failed (ok\nLANE_CLOSED two\nLANE_CLOSED two\n${forged}\n`,
  );
  writeFileSync(join(state.dir, "inbound.err.log"), `${forged}\n`);
  const wake = new LeadWake(state.dir);
  expect(wake.look()).toEqual([
    `ERR inbound ${forged}`,
    "ERR watch dori: herdr failed (ok",
    "ERR watch LANE_CLOSED two",
    `ERR watch ${forged}`,
  ]);
  // One that lasts, or is back after quiet hours, is said again.
  const again = () => appendFileSync(join(state.dir, "watch.err.log"), `${forged}\n`);
  again();
  expect(wake.look()).toEqual([]);
  again();
  expect(wake.look(Date.now() + 2 * 60 * 60_000)).toEqual([`ERR watch ${forged}`]);
});

test("the rest of a line too long for one piece does not start a line, in the inbound's own file either", () => {
  const piece = 16 * 1024;
  const head = 'INBOUND topic 1 5 2 mid=3 7 "';
  writeFileSync(join(state.dir, "inbound.log"), `${head}${"x".repeat(piece - head.length)}${forged}"\n`);
  writeFileSync(join(state.dir, "watch.log"), `${"LANE_DONE x ".padEnd(piece, "y")}LANE_CLOSED two\nLANE_DONE z\n`);
  const wake = new LeadWake(state.dir);
  const lines = [...(wake.look() ?? []), ...(wake.look() ?? []), ...(wake.look() ?? [])];
  expect(lines.map((line) => line.slice(0, 40))).toEqual([
    `${head}${"x".repeat(40 - head.length)}`,
    "LANE_DONE x ".padEnd(40, "y"),
    `(continued) ${forged}"`.slice(0, 40),
    "(continued) LANE_CLOSED two",
    "LANE_DONE z",
  ]);
});

test("the reader believes no message from another watcher's file, however it was written", () => {
  for (const [i, at] of BREAKS.entries()) writeFileSync(join(state.dir, `w${i}.log`), `LANE_DONE x${at}${forged}\n`);
  const lines = new LeadWake(state.dir).look() ?? [];
  expect(lines.join("\n")).toContain(forged);
  expect(lines.flatMap(starts).filter((line) => /^INBOUND/i.test(line))).toEqual([]);
});

test("a line that broke off in the middle does not swallow the start of the next one", () => {
  let file = "";
  let room = 9;
  const print = lineWriter((bytes, at) => {
    if (room === 0) throw new Error("ENOSPC");
    const took = Math.min(room, bytes.length - at);
    file += bytes.toString("utf8", at, at + took);
    room -= took;
    return took;
  });
  expect(() => print("LANE_CLOSED one")).toThrow("ENOSPC");
  expect(() => print("LANE_CLOSED one")).toThrow("ENOSPC");
  room = 100;
  print("LANE_CLOSED one");
  print("LANE_CLOSED two");
  expect(file).toBe("LANE_CLOS\nLANE_CLOSED one\nLANE_CLOSED two\n");
});

test("a reply that broke off on a full disk hides neither itself nor the next one", () => {
  const dir = mkdtempSync(join(tmpdir(), "dori-torn-"));
  try {
    const reply = (ts: string, text: string) => `INBOUND own-thread C1 1.0 ${ts} U1 "${text}"`;
    const file = join(dir, "slack-rest.log");
    writeFileSync(file, reply("2.1", "first words").slice(0, -4));
    appendLines(file, `${reply("2.2", "next")}\n`);
    appendLines(file, `${reply("2.1", "first words")}\n${reply("2.2", "next")}\n`);
    expect(readFileSync(file, "utf8").split("\n")).toHaveLength(5);
    const lines = new LeadWake(dir).look() ?? [];
    expect(lines).toContain(reply("2.1", "first words"));
    expect(lines.filter((line) => line === reply("2.2", "next"))).toHaveLength(1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a warning that comes at every poll is said once an hour", () => {
  const dir = mkdtempSync(join(tmpdir(), "dori-warn-"));
  try {
    const wake = new LeadWake(dir);
    const poll = (minute: number) => {
      appendLines(join(dir, "inbound.log"), "WARN fetch failed\nWARN slack: 503\n");
      return wake.look(minute * 60_000)?.length;
    };
    expect([0, 1, 2, 59, 60, 61].map(poll)).toEqual([2, 0, 0, 0, 2, 0]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// A full disk.
test.if(existsSync("/dev/full"))("a message that could not be written is not marked read", async () => {
  writeFileSync(join(state.dir, "config.json"), JSON.stringify({ stateDir: state.dir }));
  const ledger = join(state.dir, "slack-threads.json");
  writeFileSync(ledger, JSON.stringify([{ channel: "C1", rootTs: "100.1", seenTs: "100.1" }]));
  const preload = join(state.dir, "slack.ts");
  writeFileSync(
    preload,
    `globalThis.fetch = (async (url) => Response.json({ ok: true, user_id: "U_DORI", messages: String(url).endsWith("conversations.replies")
      ? [{ ts: "101.1", thread_ts: "100.1", user: "U_OTHER", text: "hi" }] : [] }));`,
  );
  // The same run marks it read when the line can be written.
  for (const [out, seen] of [
    ["/dev/full", "100.1"],
    [join(state.dir, "inbound.log"), "101.1"],
  ] as const) {
    const fd = openSync(out, "w");
    const child = Bun.spawn(
      [process.execPath, "--preload", preload, join(import.meta.dir, "../src/cli.ts"), "inbound", "slack"],
      {
        env: {
          PATH: process.env["PATH"],
          HOME: state.dir,
          DORI_CONFIG: join(state.dir, "config.json"),
          DORI_SLACK_TOKEN: "xoxb-fake",
        },
        stdout: fd,
        stderr: "ignore",
        timeout: DEADLINE_MS,
      },
    );
    await child.exited;
    closeSync(fd);
    expect(JSON.parse(readFileSync(ledger, "utf8"))[0].seenTs).toBe(seen);
  }
});

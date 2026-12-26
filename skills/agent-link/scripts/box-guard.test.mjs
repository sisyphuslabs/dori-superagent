import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const GUARD = path.join(import.meta.dir, "box-guard.sh");

let dir;
let boxes;

// A stand-in mailbox program: it only has to be a live process named like the real box.
function startBox(name) {
  const p = Bun.spawn(["bash", path.join(dir, "mailbox", "box.sh"), name], { stdin: "pipe" });
  boxes.push(p);
}

// What the stand-in terminal host does with a line: "records" logs it as a mailbox box would,
// "drops" loses it, as a plain shell in the box's place would.
const ON_LINE = {
  records: 'echo "2026-03-09T14:05:00Z $3" >> "$MAILBOX_DIR/$2.log"',
  drops: "exit 0",
};

// The host also leaves its arguments, one per line, in a file that hostCall() reads.
function fakeHost(mode) {
  const file = path.join(dir, `hc-${mode}`);
  const script = ["#!/bin/sh", `printf '%s\\n' "$@" > "$MAILBOX_DIR/host-call"`, ON_LINE[mode]];
  fs.writeFileSync(file, script.join("\n"), { mode: 0o755 });
  return file;
}

function hostCall() {
  const file = path.join(dir, "mailbox", "host-call");
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n") : null;
}

async function guard(host, box, text) {
  const p = Bun.spawn(["bash", GUARD, "send", box, text], {
    env: { PATH: process.env.PATH, MAILBOX_DIR: path.join(dir, "mailbox"), BOX_GUARD_HC: host, BOX_GUARD_TRIES: "2" },
    stdout: "pipe",
    stderr: "pipe",
  });
  return p.exited;
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "box-guard-"));
  fs.mkdirSync(path.join(dir, "mailbox"));
  fs.writeFileSync(path.join(dir, "mailbox", "box.sh"), "while read -r line; do :; done\n");
  boxes = [];
});
afterEach(async () => {
  for (const p of boxes) p.kill();
  await Promise.all(boxes.map((p) => p.exited));
  fs.rmSync(dir, { recursive: true, force: true });
});

test("refuses to deliver when the target box is not running the mailbox program", async () => {
  startBox("outbox-a");
  expect(await guard(fakeHost("records"), "inbox-a", "ping 1")).not.toBe(0);
  expect(hostCall()).toBeNull();
});

test("succeeds only once the line is in the box log", async () => {
  startBox("inbox-a");
  expect(await guard(fakeHost("records"), "inbox-a", "ping 2")).toBe(0);
  expect(hostCall()).toEqual(["send", "inbox-a", "ping 2"]);
});

test("fails when the text was accepted but never recorded", async () => {
  startBox("inbox-a");
  expect(await guard(fakeHost("drops"), "inbox-a", "ping 3")).not.toBe(0);
  expect(hostCall()).toEqual(["send", "inbox-a", "ping 3"]);
});

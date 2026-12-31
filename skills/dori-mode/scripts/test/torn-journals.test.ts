import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { Checkpoints } from "../src/checkpoints.ts";
import { Reports } from "../src/reports.ts";
import { withState } from "./fakes.ts";

const T0 = Date.parse("2026-01-01T12:00:00Z");
let state: ReturnType<typeof withState>;

beforeEach(() => {
  state = withState();
});

afterEach(() => state.done());

test("a damaged report that has its end is still an error, never an older state", () => {
  const reports = new Reports(state.dir);
  reports.report("lane-a", "milestone", "before", T0);
  appendFileSync(reports.path("lane-a"), '{"type":"report","key":"lane-a}\n');
  expect(() => reports.read("lane-a")).toThrow(`${reports.path("lane-a")}:2:`);
});

test("a report cut off mid-write costs only itself", () => {
  const reports = new Reports(state.dir);
  reports.report("lane-a", "milestone", "before", T0);
  appendFileSync(reports.path("lane-a"), '{"type":"report","key":"lane-a","ki');
  expect(reports.read("lane-a")?.lastReport?.text).toBe("before");
  reports.report("lane-a", "blocker", "after", T0 + 1);
  expect(reports.read("lane-a")).toMatchObject({ state: "blocked", lastReport: { text: "after" } });
});

test("a checkpoint cut off mid-write costs only itself", () => {
  const journal = new Checkpoints(state.dir);
  const input = { result: "ok", evidence: [], remoteEffects: [] };
  journal.write("lane-a", { ...input, step: "before" }, T0);
  appendFileSync(journal.path("lane-a"), '{"key":"lane-a","at":"2026');
  journal.write("lane-a", { ...input, step: "after" }, T0 + 1);
  expect(journal.read("lane-a").map((c) => c.step)).toEqual(["before", "after"]);
});

test("a checkpoint that was whole and is damaged now is an error: its effect may have run", () => {
  const journal = new Checkpoints(state.dir);
  mkdirSync(dirname(journal.path("lane-a")), { recursive: true });
  appendFileSync(journal.path("lane-a"), '{"key":"lane-a","at":"2026}\n');
  expect(() => journal.read("lane-a")).toThrow(`${journal.path("lane-a")}:1:`);
});

/** A disk that fills up: the next write takes `part` bytes and reports success, and every one after it says ENOSPC. */
const fullDisk = (part: number) => {
  const real = fs.writeSync;
  let first = true;
  return spyOn(fs, "writeSync").mockImplementation(((fd: number, bytes: Uint8Array) => {
    if (!first) throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
    first = false;
    return real(fd, bytes, 0, part);
  }) as typeof fs.writeSync);
};

test("a write the full disk cut short is an error, never a silent loss; the next record is whole", () => {
  const reports = new Reports(state.dir);
  reports.report("lane-a", "milestone", "before", T0);
  const disk = fullDisk(20);
  try {
    expect(() => reports.report("lane-a", "milestone", "cut", T0 + 1)).toThrow("ENOSPC");
  } finally {
    disk.mockRestore();
  }
  expect(reports.read("lane-a")?.lastReport?.text).toBe("before");
  reports.report("lane-a", "milestone", "after", T0 + 2);
  expect(reports.read("lane-a")?.lastReport?.text).toBe("after");
});

test("a checkpoint lock that could not be written is not left behind", () => {
  const journal = new Checkpoints(state.dir);
  const input = { step: "s", result: "ok", evidence: [], remoteEffects: [] };
  const disk = spyOn(fs, "writeFileSync").mockImplementation(() => {
    throw new Error("ENOSPC");
  });
  try {
    expect(() => journal.write("lane-a", input, T0)).toThrow("ENOSPC");
  } finally {
    disk.mockRestore();
  }
  expect(existsSync(`${journal.path("lane-a")}.lock`)).toBe(false);
  expect(journal.write("lane-a", input, T0).unchanged).toBe(false);
});

test("a short write that then goes through leaves the record readable exactly once", () => {
  const input = { result: "ok", evidence: [], remoteEffects: [] };
  const whole = Buffer.byteLength(
    JSON.stringify({ key: "lane-a", at: new Date(T0).toISOString(), step: "s", ...input }),
  );
  const real = fs.writeSync;
  // Half the record, then all of it but its newline.
  for (const [n, part] of [30, whole].entries()) {
    const journal = new Checkpoints(join(state.dir, String(n)));
    let first = true;
    const disk = spyOn(fs, "writeSync").mockImplementation(((fd: number, bytes: Uint8Array) => {
      const take = first ? part : bytes.length;
      first = false;
      return real(fd, bytes, 0, take);
    }) as typeof fs.writeSync);
    try {
      journal.write("lane-a", { ...input, step: "s" }, T0);
    } finally {
      disk.mockRestore();
    }
    expect(journal.read("lane-a").map((c) => c.step)).toEqual(["s"]);
  }
});

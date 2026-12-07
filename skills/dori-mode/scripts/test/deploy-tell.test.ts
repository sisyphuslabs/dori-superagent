/** Who hears a deploy result: 도리방 only for a rollback or a needs-check, the lead every time, a success in the briefing. */
import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { deployBriefing } from "../src/cli-briefing.ts";
import type { DeployOutcome } from "../src/deploy-gate.ts";
import {
  type DeployTell,
  type DeployTellDeps,
  deliverDeployTell,
  QUIET_MS,
  tellKey,
  withoutMark,
} from "../src/deploy-tell.ts";

const START = 1_000_000_000_000;
const rig = () => {
  const room: string[] = [];
  const lead: string[] = [];
  const briefed: string[] = [];
  const logged: string[] = [];
  let seen: string | undefined;
  const deps: DeployTellDeps = {
    now: () => started,
    room: (t) => void room.push(t),
    lead: (t) => void lead.push(t),
    log: (t) => void logged.push(t),
    briefing: { append: (l) => void briefed.push(l) },
    sent: {
      read: () => seen,
      write: (v: string) => {
        seen = v;
      },
    },
  };
  let started = START;
  const r = {
    deps,
    room,
    lead,
    briefed,
    logged,
    disk: () => seen,
    attach: (prior: string | undefined) => {
      seen = prior;
    },
    at: (t: number) => {
      started = t;
    },
  };
  return r;
};

const out = (o: DeployOutcome | "error", to = "b".repeat(40)): DeployTell => ({
  outcome: o,
  to,
  text: `[배포] ${to.slice(0, 7)} 시험 실패`,
});

test("a rollback, a failed rollback and a needs-check go to 도리방; every result goes to the lead", async () => {
  for (const o of ["rolled-back", "rollback-failed", "needs-check"] as const) {
    const r = rig();
    expect(await deliverDeployTell(r.deps, out(o))).toEqual({ room: true, lead: true });
    expect(r.room).toHaveLength(1);
    expect(r.lead).toHaveLength(1);
    expect(r.briefed).toHaveLength(0);
  }
});

test("nothing, busy, unsafe, blocked, not-ff and an interrupted rollback's outcome stay out of 도리방", async () => {
  for (const o of ["nothing", "busy", "unsafe", "blocked", "not-ff", "error"] as const) {
    const r = rig();
    expect(await deliverDeployTell(r.deps, out(o))).toEqual({ room: false, lead: true });
    expect(r.room).toHaveLength(0);
    expect(r.lead).toHaveLength(1);
    expect(r.briefed).toHaveLength(0);
  }
});

test("a deployed result keeps away from 도리방 and waits in the briefing lines, one line per deploy", async () => {
  const r = rig();
  const text = "[배포] aaaaaaa → ccccccc 반영, 시험 통과\n통과 도리톡";
  expect(await deliverDeployTell(r.deps, { outcome: "deployed", to: "c".repeat(40), text })).toEqual({
    room: false,
    lead: true,
  });
  expect(r.room).toHaveLength(0);
  // The briefing puts it under its own [배포] section, so the line does not say [배포] twice.
  expect(r.briefed).toEqual(["aaaaaaa → ccccccc 반영, 시험 통과"]);
});

test("the same result for the same commit is not sent to 도리방 twice within an hour; the lead still hears it", async () => {
  const r = rig();
  await deliverDeployTell(r.deps, out("rolled-back"));
  await deliverDeployTell(r.deps, out("rolled-back"));
  expect(r.room).toHaveLength(1);
  expect(r.lead).toHaveLength(2);
  r.at(START + QUIET_MS - 1);
  await deliverDeployTell(r.deps, out("rolled-back"));
  expect(r.room).toHaveLength(1);
  r.at(START + QUIET_MS);
  await deliverDeployTell(r.deps, out("rolled-back"));
  expect(r.room).toHaveLength(2);
});

test("another commit, or another outcome for the same commit, is not the same message", async () => {
  const r = rig();
  await deliverDeployTell(r.deps, out("rolled-back", "b".repeat(40)));
  await deliverDeployTell(r.deps, out("rolled-back", "d".repeat(40)));
  await deliverDeployTell(r.deps, out("rollback-failed", "b".repeat(40)));
  expect(r.room).toHaveLength(3);
});

test("the hour of quiet is kept as outcome+commit on disk, so a restarted deploy inside it stays quiet", async () => {
  const first = rig();
  await deliverDeployTell(first.deps, out("rollback-failed"));
  const saved = first.disk() ?? "";
  expect(Object.keys(JSON.parse(saved) as object)).toEqual([tellKey(out("rollback-failed"))]);
  const second = rig();
  second.attach(saved);
  await deliverDeployTell(second.deps, out("rollback-failed"));
  expect(second.room).toHaveLength(0);
  expect(second.lead).toHaveLength(1);
});

test("an unreachable lead does not stop the result from reaching 도리방", async () => {
  const r = rig();
  const deps: DeployTellDeps = { ...r.deps, lead: () => Promise.reject(new Error("inbox full")) };
  expect(await deliverDeployTell(deps, out("rolled-back"))).toEqual({ room: true, lead: false });
  expect(r.room).toHaveLength(1);
});

test("the briefing reads the waiting deploys and clears them only once sent", () => {
  const state = mkdtempSync(join(tmpdir(), "dori-briefing-"));
  const path = join(state, "deploy-tell-briefing.jsonl");
  expect(deployBriefing(state).lines).toEqual([]);
  writeFileSync(path, "a → b 반영, 시험 통과\nb → c 반영, 시험 통과\n");
  const d = deployBriefing(state);
  expect(d.lines).toHaveLength(2);
  d.clear();
  expect(existsSync(path)).toBe(false);
});

test("the words the owner reads carry no bracket mark, but a package refusal that kept one is stripped", () => {
  expect(withoutMark("[pkg] [배포] 백업")).toBe("[배포] 백업");
  expect(withoutMark("[배포] 백업")).toBe("[배포] 백업");
});

test("a room with no chatId is a failed ring: nothing remembered, nothing counted as heard by 지브", async () => {
  const r = rig();
  const deps = { ...r.deps, room: () => Promise.reject(new Error("no chatId")) };
  expect(await deliverDeployTell(deps, out("rollback-failed"))).toEqual({ room: true, lead: true });
  expect(r.disk()).toBeUndefined();
});

test("a quiet hour is recorded only once the room actually sent, so a failed ring still rings next time", async () => {
  const r = rig();
  const flaky: DeployTellDeps = {
    ...r.deps,
    room: () => Promise.reject(new Error("telegram down")),
  };
  expect(await deliverDeployTell(flaky, out("rollback-failed"))).toEqual({ room: true, lead: true });
  expect(r.disk()).toBeUndefined();
  await deliverDeployTell(r.deps, out("rollback-failed"));
  expect(r.room).toHaveLength(1);
});

test("the quiet record is outcome+commit with when the room last saw it, so a restart reads the hour back", async () => {
  const r = rig();
  await deliverDeployTell(r.deps, out("rolled-back", "e".repeat(40)));
  const seen = JSON.parse(r.disk() ?? "{}") as Record<string, { at: number; text: string }>;
  const entry = seen["rolled-back " + "e".repeat(40)];
  expect(entry?.at).toBe(START);
  expect(entry?.text).toContain("시험 실패");
});

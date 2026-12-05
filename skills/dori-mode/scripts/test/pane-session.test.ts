import { expect, spyOn, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type DoriConfig, defaultConfig } from "../src/config.ts";
import { sessionPathForPane, sessionPathForPaneWhenReady } from "../src/messenger/pane.ts";
import { sessionLogOfPids, thisBootAtMs } from "../src/messenger/session-log.ts";
import type { ChosenRuntimes } from "../src/run.ts";

const CWD = "/Users/jib/.dori-superagent";
/** root reads a mode-000 directory, so the unreadable-dir cases cannot be staged there. */
const asRoot = process.getuid?.() === 0;
const ROOM = "t8d";
const ROOM_PID = 11813;
const OTHER = "t8f";
const OTHER_PID = 48284;

const withState = async (run: (stateDir: string) => Promise<void> | void): Promise<void> => {
  const dir = mkdtempSync(join(tmpdir(), "discord-pane-session-"));
  try {
    await run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const sessionDir = (sessionsDir: string): string => join(sessionsDir, "--Users-jib-.dori-superagent--");

const session = (sessionsDir: string, started: string, id: string, pid: number): string => {
  const dir = sessionDir(sessionsDir);
  mkdirSync(join(dir, "session-holders", id), { recursive: true });
  const path = join(dir, `${started}_${id}.jsonl`);
  writeFileSync(path, "");
  writeFileSync(
    join(dir, "session-holders", id, `${pid}.json`),
    JSON.stringify({ pid, bootAtMs: thisBootAtMs(), cwd: CWD }),
  );
  return path;
};

type FakePane = { readonly id: string; readonly name?: string; readonly cwd: string; readonly pid?: number };
/** `ok`: the agent is the probe's foreground process. `pgid`: the probe names only the process group. */
type ProbeMode = "ok" | "pgid" | "fails";

const paneRuntime = (panes: readonly FakePane[], mode: ProbeMode = "ok") =>
  ({
    for: () => ({
      list: async () => panes.map(({ pid: _pid, ...pane }) => ({ ref: { runtime: "hc", id: pane.id }, ...pane })),
      probe: async (ref: { readonly id: string }) => {
        if (mode === "fails") throw new Error("hc get failed");
        const pane = panes.find((p) => p.id === ref.id);
        if (pane?.pid === undefined) return { status: "idle" as const, shellInFront: false };
        return mode === "pgid"
          ? { status: "idle" as const, shellInFront: false, pgid: pane.pid }
          : {
              status: "idle" as const,
              shellInFront: false,
              foreground: [{ name: "omo", argv: ["omo"], pid: pane.pid }],
            };
      },
    }),
  }) as unknown as ChosenRuntimes;

const configFor = (stateDir: string, leadPane = ROOM): DoriConfig => ({
  ...defaultConfig(stateDir),
  runtime: "hc",
  leadPane,
  sessionsDir: join(stateDir, "sessions"),
  defaultCwd: CWD,
});

const DISCORD_ID = "01a23fb6-e391-78c8-aa93-b50665ed7cc9";
const INCIDENT_ID = "01a23fe4-e268-7bcc-b91a-a0482090a1d8";

test("a newer session file from another lane in the same cwd is never read as the room's answer", () =>
  withState(async (stateDir) => {
    const sessionsDir = join(stateDir, "sessions");
    const room = session(sessionsDir, "2026-12-04T06-21-20-145Z", DISCORD_ID, ROOM_PID);
    const other = session(sessionsDir, "2026-12-04T07-11-34-504Z", INCIDENT_ID, OTHER_PID);
    expect(other > room).toBe(true);
    const rts = paneRuntime([
      { id: ROOM, name: "discord-chat", cwd: CWD, pid: ROOM_PID },
      { id: OTHER, name: "incident-402c3b81", cwd: CWD, pid: OTHER_PID },
    ]);
    // 2026-12-04T07:28:03.711Z: the room's lane answered, and the bridge read the other lane's log, where no answer was.
    expect(await sessionPathForPane(configFor(stateDir), rts)).toBe(room);
  }));

test("the pane is found by its bare name and by its prefixed address alike", () =>
  withState(async (stateDir) => {
    const sessionsDir = join(stateDir, "sessions");
    const room = session(sessionsDir, "2026-12-04T06-21-20-145Z", DISCORD_ID, ROOM_PID);
    const rts = paneRuntime([{ id: ROOM, name: "discord-chat", cwd: CWD, pid: ROOM_PID }]);
    expect(await sessionPathForPane(configFor(stateDir, "discord-chat"), rts)).toBe(room);
    expect(await sessionPathForPane(configFor(stateDir, `hc:${ROOM}`), rts)).toBe(room);
  }));

test("a probe naming only the process group still finds the pane's session", () =>
  withState(async (stateDir) => {
    const sessionsDir = join(stateDir, "sessions");
    const room = session(sessionsDir, "2026-12-04T06-21-20-145Z", DISCORD_ID, ROOM_PID);
    const rts = paneRuntime([{ id: ROOM, name: "discord-chat", cwd: CWD, pid: ROOM_PID }], "pgid");
    expect(await sessionPathForPane(configFor(stateDir), rts)).toBe(room);
  }));

test("the pane is listed once, and the probe's cwd names the session dir", () =>
  withState(async (stateDir) => {
    const sessionsDir = join(stateDir, "sessions");
    const room = session(sessionsDir, "2026-12-04T06-21-20-145Z", DISCORD_ID, ROOM_PID);
    let lists = 0;
    const rts = {
      for: () => ({
        // The listing names another cwd and no process at all: only the probe's own cwd and pids can find the session.
        list: async () => {
          lists++;
          return [{ ref: { runtime: "hc", id: ROOM }, name: "discord-chat", cwd: "/somewhere/else" }];
        },
        probe: async () => ({ status: "idle" as const, shellInFront: false, cwd: CWD, pgid: ROOM_PID }),
      }),
    } as unknown as ChosenRuntimes;
    expect(await sessionPathForPane(configFor(stateDir), rts)).toBe(room);
    expect(lists).toBe(1);
  }));

test.skipIf(asRoot)("a session directory that cannot be read is reported once, not taken for no holder", () =>
  withState(async (stateDir) => {
    const sessionsDir = join(stateDir, "sessions");
    const dir = sessionDir(sessionsDir);
    mkdirSync(dir, { recursive: true });
    chmodSync(dir, 0o000);
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(sessionLogOfPids(sessionsDir, CWD, [ROOM_PID])).toBeUndefined();
      expect(sessionLogOfPids(sessionsDir, CWD, [ROOM_PID])).toBeUndefined();
      expect(errors.mock.calls).toHaveLength(1);
      expect(String(errors.mock.calls[0]?.[0])).toContain("session dir unreadable");
    } finally {
      errors.mockRestore();
      chmodSync(dir, 0o755);
    }
  }),
);

test("a session directory that is simply absent is not an error worth a line", () =>
  withState(async (stateDir) => {
    const sessionsDir = join(stateDir, "sessions");
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      // No session was ever held here: the ordinary case, and one the poll repeats every 1.5s.
      expect(sessionLogOfPids(sessionsDir, CWD, [ROOM_PID])).toBeUndefined();
      expect(errors.mock.calls).toHaveLength(0);
    } finally {
      errors.mockRestore();
    }
  }));

test("without a holder record for the pane's agent, no session log is guessed", () =>
  withState(async (stateDir) => {
    const sessionsDir = join(stateDir, "sessions");
    session(sessionsDir, "2026-12-04T06-21-20-145Z", DISCORD_ID, ROOM_PID);
    const rts = paneRuntime([{ id: ROOM, name: "discord-chat", cwd: CWD, pid: 999_999 }]);
    expect(await sessionPathForPane(configFor(stateDir), rts)).toBeUndefined();
  }));

test("a pane whose pid cannot be read gets no path, rather than the newest file of its cwd", () =>
  withState(async (stateDir) => {
    const sessionsDir = join(stateDir, "sessions");
    session(sessionsDir, "2026-12-04T06-21-20-145Z", DISCORD_ID, ROOM_PID);
    const noAgent = paneRuntime([{ id: ROOM, name: "discord-chat", cwd: CWD }]);
    const probeFails = paneRuntime([{ id: ROOM, name: "discord-chat", cwd: CWD, pid: ROOM_PID }], "fails");
    expect(await sessionPathForPane(configFor(stateDir), noAgent)).toBeUndefined();
    expect(await sessionPathForPane(configFor(stateDir), probeFails)).toBeUndefined();
  }));

test("two sessions held by one pane process are ambiguous and get no path", () =>
  withState(async (stateDir) => {
    const sessionsDir = join(stateDir, "sessions");
    session(sessionsDir, "2026-12-04T06-21-20-145Z", DISCORD_ID, ROOM_PID);
    session(sessionsDir, "2026-12-04T07-11-34-504Z", INCIDENT_ID, ROOM_PID);
    const rts = paneRuntime([{ id: ROOM, name: "discord-chat", cwd: CWD, pid: ROOM_PID }]);
    expect(await sessionPathForPane(configFor(stateDir), rts)).toBeUndefined();
  }));

test("a pane no runtime lists gets no path at all", () =>
  withState(async (stateDir) => {
    const sessionsDir = join(stateDir, "sessions");
    session(sessionsDir, "2026-12-04T06-21-20-145Z", DISCORD_ID, ROOM_PID);
    const rts = paneRuntime([]);
    expect(await sessionPathForPane(configFor(stateDir, "nobody"), rts)).toBeUndefined();
  }));

test("a holder record left by an earlier boot is not this pane's, however well the pid matches", () =>
  withState(async (stateDir) => {
    const sessionsDir = join(stateDir, "sessions");
    const dir = sessionDir(sessionsDir);
    mkdirSync(join(dir, "session-holders", DISCORD_ID), { recursive: true });
    writeFileSync(join(dir, `2026-12-03T06-21-20-145Z_${DISCORD_ID}.jsonl`), "");
    writeFileSync(
      join(dir, "session-holders", DISCORD_ID, `${ROOM_PID}.json`),
      JSON.stringify({ pid: ROOM_PID, bootAtMs: thisBootAtMs() - 600_000, cwd: CWD }),
    );
    const rts = paneRuntime([{ id: ROOM, name: "discord-chat", cwd: CWD, pid: ROOM_PID }]);
    expect(await sessionPathForPane(configFor(stateDir), rts)).toBeUndefined();
  }));

test("a probe that has not caught up yet is retried, so a message in that window is not lost", () =>
  withState(async (stateDir) => {
    const sessionsDir = join(stateDir, "sessions");
    const live = session(sessionsDir, "2026-12-04T06-21-20-145Z", DISCORD_ID, ROOM_PID);
    let probes = 0;
    const rts = {
      for: () => ({
        list: async () => [{ ref: { runtime: "hc", id: ROOM }, name: "discord-chat", cwd: CWD, pid: ROOM_PID }],
        probe: async () => {
          probes += 1;
          return probes === 1
            ? { status: "idle" as const, shellInFront: false }
            : {
                status: "idle" as const,
                shellInFront: false,
                foreground: [{ name: "omo", argv: ["omo"], pid: ROOM_PID }],
              };
        },
      }),
    } as unknown as ChosenRuntimes;
    expect(await sessionPathForPaneWhenReady(configFor(stateDir), rts, 3, 0)).toBe(live);
    expect(probes).toBeGreaterThan(1);
  }));

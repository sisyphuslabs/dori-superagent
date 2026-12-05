/**
 * The inbound log is the only surface a handed-over Slack message leaves (the monitor sees unread counts only), so a wrong
 * path or a silenced write error would make the room unobservable in production with nothing to show for it.
 *
 * Each test gets its own parent directory: the log lives at `<stateDir>/../logs`, and a shared tmpdir would let tests
 * append to each other's file.
 */
import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { slackInboundLog } from "../src/cli-slack.ts";
import { defaultConfig } from "../src/config.ts";

const withHome = async (run: (home: string) => Promise<void> | void): Promise<void> => {
  const home = mkdtempSync(join(tmpdir(), "slack-log-home-"));
  try {
    await run(home);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
};

const stateIn = (home: string): string => {
  const state = join(home, "state");
  mkdirSync(state, { recursive: true });
  return state;
};

test("the inbound log creates its directory and appends one line per message", () =>
  withHome(async (home) => {
    const stateDir = stateIn(home);
    const log = slackInboundLog({ ...defaultConfig(stateDir), stateDir });
    log('INBOUND threads-view C1 - 100.2 U_OWNER "빌드 다시 돌려봐"');
    log('INBOUND threads-view C1 - 100.3 U_OWNER "한 번 더"');

    const written = readFileSync(join(home, "logs", "slack-inbound.log"), "utf8");
    expect(written).toContain("100.2");
    expect(written).toContain("100.3");
    expect(written.split("\n").filter(Boolean)).toHaveLength(2);
  }));

// A root runner ignores the mode bits, so the append would succeed and the assertion would fail for the environment.
test.skipIf(process.getuid?.() === 0)("an unwritable log warns once and keeps the receiver alive", () =>
  withHome(async (home) => {
    const stateDir = stateIn(home);
    // A read-only logs directory makes every append fail. (A directory in the file's place does not: appendFileSync on a
    // macOS directory succeeded, so that fixture would have silently tested nothing.)
    const logs = join(home, "logs");
    mkdirSync(logs, { recursive: true });
    chmodSync(logs, 0o555);
    try {
      const log = slackInboundLog({ ...defaultConfig(stateDir), stateDir });
      const said: string[] = [];
      const original = console.log;
      console.log = (line: string) => said.push(String(line));
      try {
        log("first");
        log("second");
      } finally {
        console.log = original;
      }
      expect(said.filter((l) => l.includes("cannot be written"))).toHaveLength(1);
    } finally {
      chmodSync(logs, 0o755);
    }
  }),
);

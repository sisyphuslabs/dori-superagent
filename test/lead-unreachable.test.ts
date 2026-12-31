import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { main } from "../src/cli.ts";
import { href } from "./fake.ts";
import { setup } from "./harness-setup.ts";
import { captureIo } from "./inbox-setup.ts";

const EVIDENCE = "https://github.com/o/r/pull/1";

function world() {
  const s = setup();
  writeFileSync(s.brief, "Fix the flaky login test.\nPlacement: none\n");
  const dori = (...argv: string[]) => captureIo(() => main(argv, s.d));
  const start = () => dori("start", "fix-login", "--brief", s.brief, "--workspace", "w1");
  const queued = () => s.d.store.queued(href("w1:p1")).map((m) => m.text.split("\n")[0]);
  return { ...s, dori, start, queued };
}

describe("a lead that cannot be reached does not turn recorded work into a failed command", () => {
  test("start, report and ready with the lead's pane gone succeed and leave their messages queued", async () => {
    const { w, d, dori, start, queued } = world();
    w.panes.delete("w1:p1");
    const started = await start();
    expect(started.code).toBe(0);
    expect(started.out).toMatch(/^STARTED fix-login pane=.*\nQUEUED lead$/);
    expect(await dori("report", "fix-login", "--text", "halfway")).toEqual({
      code: 0,
      out: "REPORTED fix-login\nQUEUED lead",
    });
    expect(await dori("ready", "fix-login", "--text", "fixed", "--evidence", EVIDENCE)).toEqual({
      code: 0,
      out: "READY fix-login\nQUEUED lead",
    });
    expect(d.store.lane("fix-login")!.status).toBe("ready");
    expect(queued()).toEqual([
      expect.stringContaining("[START fix-login]"),
      "[REPORT fix-login] halfway",
      "[READY fix-login] fixed",
    ]);
  });

  test("start whose message may or may not have reached the lead prints STARTED and HELD, exit 3", async () => {
    const { w, d, start } = world();
    w.promptFails.set("w1:p1", "no answer from the agent");
    const started = await start();
    expect(started.code).toBe(3);
    expect(started.out).toMatch(/^STARTED fix-login pane=.*\nHELD lead: /);
    expect(d.store.lane("fix-login")!.status).toBe("working");
  });
});

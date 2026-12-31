import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.ts";
import { Refusal } from "../src/refusal.ts";
import { acquire, release } from "../src/loop-lock.ts";
import { World } from "./fake.ts";
import { captureIo } from "./inbox-setup.ts";

describe("one duty loop per home", () => {
  test("a second dori duty refuses while a live loop holds duty/lock, and runs once the lock is released", async () => {
    const d = new World().deps();
    const lock = d.store.lockPath("duty");
    const first = acquire(d, lock);
    if (!("nonce" in first)) throw new Error(`could not take the lock: ${first.holder}`);
    await expect(main(["duty", "--once"], d)).rejects.toThrow(Refusal);
    await expect(main(["duty", "--once"], d)).rejects.toThrow(
      `another duty loop runs in this home (locked by pid ${process.pid})`,
    );
    release(d, first.nonce, lock);
    expect((await captureIo(() => main(["duty", "--once"], d))).code).toBe(0);
    expect(existsSync(lock)).toBe(false);
  });

  test("a lock whose pid now belongs to another program does not hold, whichever version wrote it", () => {
    const d = new World().deps();
    const lock = d.store.lockPath("duty");
    const other = Bun.spawn(["sleep", "30"]);
    try {
      for (const stale of [
        { pid: other.pid, at: Date.now(), nonce: "gone", started: "another start" },
        { pid: other.pid, at: Date.now() - 7 * 86_400_000, nonce: "written before locks named the start" },
      ]) {
        writeFileSync(lock, JSON.stringify(stale));
        const taken = acquire(d, lock);
        if (!("nonce" in taken)) throw new Error(taken.holder);
        release(d, taken.nonce, lock);
      }
      for (const live of [
        { pid: other.pid, at: Date.now(), nonce: "an older version, still running" },
        { pid: other.pid, at: 0, nonce: "a holder that could not read its own start", started: null },
      ]) {
        writeFileSync(lock, JSON.stringify(live));
        expect(acquire(d, lock)).toEqual({ holder: `locked by pid ${other.pid}` });
      }
    } finally {
      other.kill();
    }
  });

  test("a live holder in another locale and time zone keeps its lock", async () => {
    const d = new World().deps();
    const lock = d.store.lockPath("duty");
    const code = `import { acquire } from ${JSON.stringify(join(import.meta.dir, "../src/loop-lock.ts"))};
      console.log(JSON.stringify(acquire({ now: () => 1 }, ${JSON.stringify(lock)})));
      process.stdin.resume();`;
    const child = Bun.spawn([process.execPath, "-e", code], {
      env: { ...process.env, LC_ALL: "ko_KR.UTF-8", TZ: "Asia/Seoul" },
      stdin: "pipe",
      stdout: "pipe",
    });
    try {
      const first = await child.stdout.getReader().read();
      expect(new TextDecoder().decode(first.value)).toContain("nonce");
      expect(JSON.parse(readFileSync(lock, "utf8"))).toHaveProperty("started");
      expect(acquire(d, lock)).toEqual({ holder: `locked by pid ${child.pid}` });
    } finally {
      child.kill("SIGKILL");
      await child.exited;
    }
    expect(acquire(d, lock)).toHaveProperty("nonce");
  });

  test("the hourly loop's lock is separate: holding it does not stop the duty loop", async () => {
    const d = new World().deps();
    const loop = acquire(d);
    if (!("nonce" in loop)) throw new Error("could not take the loop lock");
    expect((await captureIo(() => main(["duty", "--once"], d))).code).toBe(0);
    release(d, loop.nonce);
  });
});

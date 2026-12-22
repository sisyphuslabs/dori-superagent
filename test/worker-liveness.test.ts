import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { takeInboxLock } from "../src/inbox-lock.ts";
import { acquire, release } from "../src/loop-lock.ts";
import { alive } from "../skills/dori-mode/scripts/src/checkpoint-lock.ts";
import { setup } from "./loop-setup.ts";

// Keep the child waitable until the test finishes. Bun reaps its own children immediately.
const fixture = `
import os, sys
pid = os.fork()
if pid == 0:
    with open('/proc/self/comm', 'w') as comm:
        comm.write('worker ) Z name')
    os._exit(0)
try:
    os.waitid(os.P_PID, pid, os.WEXITED | os.WNOWAIT)
    print(pid, flush=True)
    sys.stdin.read(1)
finally:
    os.waitpid(pid, 0)
`;

test.skipIf(process.platform !== "linux" || !Bun.which("python3"))(
  "unreaped Linux workers release local locks while their live parent keeps its own",
  async () => {
    const proc = Bun.spawn(["python3", "-c", fixture], { stdin: "pipe", stdout: "pipe" });
    try {
      const row = await proc.stdout.getReader().read();
      const pid = Number(new TextDecoder().decode(row.value));
      expect(Number.isSafeInteger(pid) && pid > 0).toBe(true);
      process.kill(pid, 0);
      const { d } = setup();
      const owned = (owner: number) => JSON.stringify({ pid: owner, host: hostname(), at: d.now(), nonce: "seed" });
      const loop = join(d.store.root, "loop.pid");
      const inbox = join(d.store.root, "inbox.pid");
      writeFileSync(loop, owned(proc.pid));
      writeFileSync(inbox, owned(proc.pid));
      expect(acquire(d, loop)).toHaveProperty("holder");
      expect(takeInboxLock(inbox, d.now())).toBeUndefined();
      expect(alive(proc.pid)).toBe(true);
      writeFileSync(loop, owned(pid));
      writeFileSync(inbox, owned(pid));
      const result = acquire(d, loop);
      const unlock = takeInboxLock(inbox, d.now());
      if ("nonce" in result) release(d, result.nonce, loop);
      unlock?.();
      expect({ loop: "nonce" in result, inbox: !!unlock, checkpoint: !alive(pid) }).toEqual({
        loop: true,
        inbox: true,
        checkpoint: true,
      });
    } finally {
      await proc.stdin.end();
      await proc.exited;
    }
  },
);

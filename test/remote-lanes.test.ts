import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { dutyTick } from "../src/duty.ts";
import { addMachine } from "../src/fleet.ts";
import { flushInbox } from "../src/inbox.ts";
import { inboxFile, refOfFile } from "../src/inbox-files.ts";
import { startLane } from "../src/lanes.ts";
import { Refusal } from "../src/refusal.ts";
import type { Exec } from "../src/runtime/exec.ts";
import { HcRuntime } from "../src/runtime/hc/index.ts";
import { formatRef, parseRef, type SessionRef } from "../src/runtime/types.ts";
import { terminal } from "./fake-hc.ts";
import { lane as baseSpec, rig, SH } from "./hc-rig.ts";
import { World, href } from "./fake.ts";

describe("remote hc refs", () => {
  test("parseRef and formatRef accept remote hc:<machine>/<addr> and reject unsafe forms", () => {
    const ref: SessionRef = { runtime: "hc", id: "dori-mini-2/t7" };
    expect(parseRef("hc:dori-mini-2/t7")).toEqual(ref);
    expect(formatRef(ref)).toBe("hc:dori-mini-2/t7");
    expect(parseRef(formatRef(ref))).toEqual(ref);

    for (const bad of ["hc:../t7", "hc:./t7", "hc:/t7", "hc:a/b/t7", "dori-mini-2/t7", "hc:BAD/t7"]) {
      expect(parseRef(bad)).toBeUndefined();
    }
  });

  test("inboxFile/refOfFile round-trip remote hc refs without slashes and Store/flushInbox drain them", async () => {
    const w = new World();
    const d = w.deps({ runtime: "hc" });
    const remoteRef: SessionRef = { runtime: "hc", id: "dori-mini-2/t7" };
    const localRef: SessionRef = { runtime: "hc", id: "t7" };

    const remotePath = inboxFile(d.store.root, remoteRef);
    const localPath = inboxFile(d.store.root, localRef);
    expect(basename(remotePath)).toBe("hc--t7@dori-mini-2.jsonl");
    expect(basename(localPath)).toBe("hc--t7.jsonl");
    expect(refOfFile(basename(remotePath))).toEqual(remoteRef);
    expect(refOfFile(basename(localPath))).toEqual(localRef);

    w.hc.terminals.set("dori-mini-2/t7", terminal({ status: { state: "idle", app: "omo" } }));
    d.store.enqueue(remoteRef, { at: 100, from: "lead", text: "check remote build" });
    expect(d.store.inboxPanes()).toEqual([remoteRef]);

    expect(await flushInbox(d, remoteRef)).toBe("delivered");
    expect(w.hc.sent).toEqual([{ id: "dori-mini-2/t7", text: "check remote build" }]);
    expect(d.store.inboxPanes()).toEqual([]);
  });
});

describe("HcRuntime.create on remote machine", () => {
  test("passes --on <machine>, omits --cwd when empty, normalizes remote ref, and scopes liveNames", async () => {
    const { fake, rt } = rig(
      {
        t1: terminal({ name: "lane-k" }),
        "other-box/t1": terminal({ name: "lane-k" }),
      },
      SH,
    );
    const calls: string[][] = [];
    const remoteExec: Exec = async (cmd, argv, opts) => {
      if (cmd === "hc" && argv[0] === "--json" && argv[1] === "run") {
        calls.push(argv.slice(1));
        const onAt = argv.indexOf("--on");
        const machine = onAt >= 0 ? argv[onAt + 1] : undefined;
        const addr = machine ? `${machine}/t7` : "t7";
        return { code: 0, stdout: `${JSON.stringify({ address: addr, state: "live" })}\n`, stderr: "" };
      }
      return fake.exec(cmd, argv, opts);
    };
    const remoteRt = new HcRuntime(remoteExec, { env: SH, sleep: async () => {}, log: () => {} });

    const ref = await remoteRt.create({ ...baseSpec, cwd: "", machine: "dori-mini-2" });
    expect(ref).toEqual({ runtime: "hc", id: "dori-mini-2/t7", group: "g1" });
    expect(calls[0]).toEqual([
      "run",
      "--on",
      "dori-mini-2",
      "--bg",
      "--no-parent",
      "--no-notify",
      "--label",
      "dori.group=g1",
      "--label",
      "dori.role=lane",
      "--label",
      "dori.name=Lane K",
      "--label",
      "dori.lane=Lane K",
      "--name",
      "lane-k",
      "--",
      "env",
      "A=1",
      "B=it's a b",
      "/bin/zsh",
    ]);

    // A live terminal with the same slug on the target remote machine drops --name.
    fake.terminals.set("dori-mini-2/t9", terminal({ name: "lane-k" }));
    await remoteRt.create({ ...baseSpec, cwd: "/srv/repo", machine: "dori-mini-2" });
    expect(calls[1]).toContain("--on");
    expect(calls[1]).toContain("--cwd");
    expect(calls[1]).toContain("/srv/repo");
    expect(calls[1]).not.toContain("--name");

    // A mock returning bare "t2" still normalizes to "<machine>/t2" when machine is remote.
    const { rt: bareRt } = rig({}, SH);
    expect(await bareRt.create({ ...baseSpec, cwd: "", machine: "dori-mini-2" })).toEqual({
      runtime: "hc",
      id: "dori-mini-2/t1",
      group: "g1",
    });

    // Invalid remote machine names are rejected before running hc.
    await expect(rt.create({ ...baseSpec, machine: "../evil" })).rejects.toThrow(/invalid remote machine/);
    await expect(rt.create({ ...baseSpec, machine: "BAD_HOST" })).rejects.toThrow(/invalid remote machine/);
  });
});

describe("startLane + dutyTick on remote hc machine", () => {
  function setupRemoteHc(opts: { fileWriteFails?: boolean } = {}) {
    const w = new World();
    const writes: { argv: readonly string[]; stdin: string | undefined }[] = [];
    const baseExec = w.exec;
    w.exec = async (cmd, argv, options) => {
      if (cmd === "hc" && argv[0] === "exec" && argv[1] === "--on" && argv[2] === "dori-mini-2") {
        return { code: 0, stdout: '{"load1":0.5,"cores":8,"memFreePct":75,"activeLanes":0}', stderr: "" };
      }
      if (cmd === "hc" && argv[0] === "file" && argv[1] === "write") {
        writes.push({ argv, stdin: options?.stdin });
        if (opts.fileWriteFails) return { code: 1, stdout: "", stderr: "permission denied" };
        return { code: 0, stdout: "", stderr: "" };
      }
      if (cmd === "hc" && argv[0] === "--json" && argv[1] === "run") {
        const onAt = argv.indexOf("--on");
        const machine = onAt >= 0 ? argv[onAt + 1] : undefined;
        w.hc.calls.push(argv.slice(1));
        const addr = machine ? `${machine}/t7` : "t7";
        w.hc.terminals.set(addr, terminal({ status: { state: "idle", app: "omo" }, turn: 0 }));
        return { code: 0, stdout: `${JSON.stringify({ address: addr, state: "live" })}\n`, stderr: "" };
      }
      return baseExec(cmd, argv, options);
    };
    const d = w.deps({ runtime: "hc" });
    const lead = w.addPane("w1:p1", "idle");
    d.store.setRole("lead", href("w1:p1"));
    addMachine(d.store.root, { name: "dori-mini-2", maxLanes: 4, tags: ["mac"] });
    const brief = join(d.store.root, "brief.md");
    writeFileSync(brief, "Run remote test suite on dori-mini-2.");
    return { w, d, lead, brief, writes };
  }

  test("syncs brief, opens remote hc session, stores remote ref, and dutyTick probes/flushes it", async () => {
    const { w, d, lead, brief, writes } = setupRemoteHc();

    const lane = await startLane(d, "remote-k", brief);
    expect(lane.machine).toBe("dori-mini-2");
    expect(lane.sessionRef).toEqual({ runtime: "hc", id: "dori-mini-2/t7", group: expect.any(String) });
    expect(d.store.lane("remote-k")?.sessionRef).toEqual(lane.sessionRef);
    expect(lane.cwd).toBe("");

    expect(writes).toHaveLength(1);
    expect(writes[0]?.argv).toEqual(["file", "write", "--on", "dori-mini-2", ".dori/briefs/remote-k.md"]);
    expect(writes[0]?.stdin).toContain("Run remote test suite on dori-mini-2.");
    expect(writes[0]?.stdin).toContain("dori ready remote-k --text");

    const runCall = w.hc.calls.find((c) => c[0] === "run");
    expect(runCall).toBeDefined();
    expect(runCall).toContain("--on");
    expect(runCall).toContain("dori-mini-2");
    expect(runCall).not.toContain("--cwd");

    expect(w.hc.sent[0]?.id).toBe("dori-mini-2/t7");
    expect(w.hc.sent[0]?.text).toContain("Read your brief at .dori/briefs/remote-k.md");
    expect(lead.received.at(-1)).toBe("[START remote-k] lane opened in hc:dori-mini-2/t7 machine=dori-mini-2");

    // Enqueue a message to the remote ref and verify dutyTick flushes and probes it cleanly.
    d.store.enqueue(lane.sessionRef, { at: d.now(), from: "lead", text: "status update please" });
    expect(basename(d.store.inboxPath(lane.sessionRef))).toBe("hc--t7@dori-mini-2.jsonl");
    const events = await dutyTick(d);
    expect(events).toContainEqual({ pane: "hc:dori-mini-2/t7", action: "flushed" });
    expect(w.hc.sent.at(-1)).toEqual({ id: "dori-mini-2/t7", text: "status update please" });
    expect(d.store.inboxPanes()).toEqual([]);
  });

  test("refuses cleanly when remote brief sync fails and opens no session", async () => {
    const { w, d, brief } = setupRemoteHc({ fileWriteFails: true });
    await expect(startLane(d, "sync-fail", brief, { cwd: "/srv/remote-only" })).rejects.toThrow(Refusal);
    expect(w.hc.calls.some((c) => c[0] === "run")).toBe(false);
    expect(d.store.lane("sync-fail")).toBeUndefined();
  });
});

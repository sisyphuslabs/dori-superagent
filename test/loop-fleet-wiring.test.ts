import { describe, expect, test } from "bun:test";
import { main } from "../src/cli.ts";
import { parse, USAGE } from "../src/cli-args.ts";
import { addMachine } from "../src/fleet.ts";
import { stopLaneVaultProxy } from "../src/lane-vault.ts";
import { addModel } from "../src/models.ts";
import { Refusal } from "../src/refusal.ts";
import type { ExecResult } from "../src/runtime/exec.ts";
import { captureIo } from "./inbox-setup.ts";
import { setup } from "./loop-setup.ts";

function setupFleet(probes: Record<string, ExecResult>) {
  return setup({
    exec: (inner) => async (cmd, argv, options) => {
      if (cmd === "hc" && argv[0] === "exec" && argv[1] === "--on") {
        return probes[argv[2] ?? ""] ?? { code: 1, stdout: "", stderr: "unreachable" };
      }
      return inner(cmd, argv, options);
    },
  });
}

describe("loopTick fleet wiring", () => {
  test("picks healthy remote machine when local host is overloaded and caps starts at machine maxLanes", async () => {
    const { w, d, add, tick } = setupFleet({
      "mini-a": { code: 0, stdout: '{"load1":0.5,"cores":8,"memFreePct":80,"activeLanes":0}\n', stderr: "" },
      "mini-b": { code: 0, stdout: '{"load1":2.0,"cores":8,"memFreePct":70,"activeLanes":1}\n', stderr: "" },
    });
    w.host = { load1: 99, cores: 4, memFreePct: 2 };
    addMachine(d.store.root, { name: "mini-a", maxLanes: 1, minMemFreePct: 10 });
    addMachine(d.store.root, { name: "mini-b", maxLanes: 2, minMemFreePct: 10 });
    add("task-one", { priority: 1 });
    add("task-two", { priority: 2 });
    add("task-three", { priority: 3 });

    const run = await tick({ maxLanes: 5, maxStarts: 3 });
    expect(run.started).toEqual(["task-one (p1 @mini-a)", "task-two (p2 @mini-b)"]);
    expect(d.store.lane("task-one")?.machine).toBe("mini-a");
    expect(d.store.lane("task-two")?.machine).toBe("mini-b");
    expect(d.store.lane("task-three")).toBeUndefined();
    expect(d.store.item("task-three")?.status).toBe("open");
    expect(run.held[0]).toContain("fleet busy/offline:");
    expect(run.held[0]).toContain("mini-a: lanes full (1/1)");
    expect(run.held[0]).toContain("mini-b: lanes full (2/2)");
  });

  test("holds with fleet busy/offline when every configured machine is offline or over capacity", async () => {
    const { d, add, tick } = setupFleet({
      "down-box": { code: 1, stdout: "", stderr: "connection refused" },
      "full-box": { code: 0, stdout: '{"load1":1.0,"cores":8,"memFreePct":75,"activeLanes":2}\n', stderr: "" },
    });
    addMachine(d.store.root, { name: "down-box", maxLanes: 3, minMemFreePct: 10 });
    addMachine(d.store.root, { name: "full-box", maxLanes: 2, minMemFreePct: 10 });
    add("queued-item");

    const run = await tick({ maxLanes: 5, maxStarts: 2 });
    expect(run.started).toEqual([]);
    expect(d.store.lane("queued-item")).toBeUndefined();
    expect(d.store.item("queued-item")?.status).toBe("open");
    expect(run.held[0]).toStartWith("fleet busy/offline: ");
    expect(run.held[0]).toContain("down-box: offline");
    expect(run.held[0]).toContain("full-box: lanes full (2/2)");
  });
});

describe("dori start CLI flags", () => {
  test("parses --vault-proxy and keeps bare STARTED output unchanged when no flags or configs set", async () => {
    const parsed = parse(["start", "k", "--brief", "b.md", "--vault-proxy", "--model", "m1"]);
    expect(parsed.flags.get("vault-proxy")).toEqual(["true"]);
    expect(parsed.flags.get("model")).toEqual(["m1"]);
    expect(() => parse(["start", "k", "--vault-proxy=yes"])).toThrow("--vault-proxy takes no value");
    expect(USAGE).toContain("[--model M] [--profile P] [--machine M] [--fleet-tag T] [--vault-proxy]");

    const { d, brief } = setup();
    const res = await captureIo(() =>
      main(["start", "bare-lane", "--brief", brief, "--cwd", d.store.root, "--workspace", "w1"], d),
    );
    expect(res.code).toBe(0);
    const lane = d.store.lane("bare-lane")!;
    expect(res.out).toBe(`STARTED bare-lane pane=${lane.paneId} brief=${lane.brief}`);
    expect(lane.machine).toBeUndefined();
    expect(lane.model).toBeUndefined();
  });

  test("passes --model, --profile, --machine, --fleet-tag, --vault-proxy and refuses invalid --profile", async () => {
    const { d, brief } = setupFleet({
      "gpu-box": { code: 0, stdout: '{"load1":0.5,"cores":8,"memFreePct":85,"activeLanes":0}\n', stderr: "" },
      "cpu-box": { code: 0, stdout: '{"load1":0.2,"cores":8,"memFreePct":90,"activeLanes":0}\n', stderr: "" },
    });
    addMachine(d.store.root, { name: "gpu-box", maxLanes: 3, tags: ["gpu"] });
    addMachine(d.store.root, { name: "cpu-box", maxLanes: 3, tags: ["cpu"] });
    addModel(d.store.root, { id: "fast-m", provider: "openai", model: "gpt-fast", profiles: ["fast"] });
    addModel(d.store.root, { id: "deep-m", provider: "anthropic", model: "claude-deep", profiles: ["deep"] });

    await expect(
      main(["start", "bad-prof", "--brief", brief, "--cwd", d.store.root, "--profile", "bogus"], d),
    ).rejects.toThrow(Refusal);
    expect(d.store.lane("bad-prof")).toBeUndefined();

    const byProfile = await captureIo(() =>
      main(
        [
          "start",
          "tag-lane",
          "--brief",
          brief,
          "--cwd",
          d.store.root,
          "--workspace",
          "w1",
          "--profile",
          "deep",
          "--fleet-tag",
          "gpu",
        ],
        d,
      ),
    );
    expect(byProfile.code).toBe(0);
    const tagLane = d.store.lane("tag-lane")!;
    expect(tagLane.machine).toBe("gpu-box");
    expect(tagLane.model).toBe("claude-deep");
    expect(byProfile.out).toBe(
      `STARTED tag-lane pane=${tagLane.paneId} brief=${tagLane.brief} machine=gpu-box model=claude-deep`,
    );

    try {
      const explicit = await captureIo(() =>
        main(
          [
            "start",
            "explicit-lane",
            "--brief",
            brief,
            "--cwd",
            d.store.root,
            "--workspace",
            "w1",
            "--model",
            "custom-m",
            "--machine",
            "cpu-box",
            "--vault-proxy",
          ],
          d,
        ),
      );
      expect(explicit.code).toBe(0);
      const exLane = d.store.lane("explicit-lane")!;
      expect(exLane.machine).toBe("cpu-box");
      expect(exLane.model).toBe("custom-m");
      expect(typeof exLane.vaultProxyPid).toBe("number");
      expect(explicit.out).toBe(
        `STARTED explicit-lane pane=${exLane.paneId} brief=${exLane.brief} machine=cpu-box model=custom-m`,
      );
    } finally {
      stopLaneVaultProxy(d.store.lane("explicit-lane")?.vaultProxyPid);
    }
  });
});

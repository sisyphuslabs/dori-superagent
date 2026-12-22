import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { addMachine } from "../src/fleet.ts";
import { activeVaultSecretIds, stopLaneVaultProxy, vaultBriefNote } from "../src/lane-vault.ts";
import { done, ready, startLane } from "../src/lanes.ts";
import { addModel } from "../src/models.ts";
import { Refusal } from "../src/refusal.ts";
import type { Exec } from "../src/runtime/exec.ts";
import { revokeSecret, setSecret } from "../src/vault-store.ts";
import { World, href } from "./fake.ts";
import { setup } from "./harness-setup.ts";

let killSpy: ReturnType<typeof spyOn> | undefined;

afterEach(() => {
  killSpy?.mockRestore();
  killSpy = undefined;
});

function setupWithExec(wrap: (base: Exec) => Exec) {
  const w = new World();
  w.exec = wrap(w.exec);
  const d = w.deps();
  const lead = w.addPane("w1:p1", "idle");
  d.store.setRole("lead", href("w1:p1"));
  const brief = join(d.store.root, "brief.md");
  writeFileSync(brief, "Fix the flaky login test.");
  return { w, d, lead, brief };
}

function envMap(calls: readonly { cmd: string; argv: readonly string[] }[], label: string): Record<string, string> {
  const tab = calls.find(
    (c) => c.cmd === "herdr" && c.argv[0] === "tab" && c.argv[1] === "create" && c.argv.includes(label),
  );
  if (!tab) return {};
  const out: Record<string, string> = {};
  for (let i = 0; i < tab.argv.length - 1; i++) {
    if (tab.argv[i] !== "--env") continue;
    const entry = tab.argv[i + 1] ?? "";
    const eq = entry.indexOf("=");
    if (eq > 0) out[entry.slice(0, eq)] = entry.slice(eq + 1);
  }
  return out;
}

describe("startLane model auto-wiring", () => {
  test("leaves launch command unchanged when models.json is empty", async () => {
    const { w, d, brief } = setup();
    const lane = await startLane(d, "plain-lane", brief, { group: "w1", cwd: d.store.root });
    expect(lane.model).toBeUndefined();
    expect(w.panes.get(lane.paneId)?.ran[0]).toStartWith("omo 'Read your brief at ");
    expect(w.panes.get(lane.paneId)?.ran[0]).not.toContain("--model");
  });

  test("auto-selects configured model, respects --profile, and honors explicit --model override", async () => {
    const { w, d, brief } = setup();
    addModel(d.store.root, { id: "daily", provider: "openai", model: "gpt-4o-mini", profiles: ["everyday"] });
    addModel(d.store.root, { id: "deep", provider: "anthropic", model: "claude-opus-4", profiles: ["deep"] });

    const auto = await startLane(d, "auto-model", brief, { group: "w1", cwd: d.store.root });
    expect(auto.model).toBe("gpt-4o-mini");
    expect(d.store.lane("auto-model")?.model).toBe("gpt-4o-mini");
    expect(w.panes.get(auto.paneId)?.ran[0]).toStartWith("omo --model 'gpt-4o-mini' 'Read your brief at ");

    const deep = await startLane(d, "deep-model", brief, { group: "w1", cwd: d.store.root, profile: "deep" });
    expect(deep.model).toBe("claude-opus-4");
    expect(w.panes.get(deep.paneId)?.ran[0]).toStartWith("omo --model 'claude-opus-4' 'Read your brief at ");

    const explicit = await startLane(d, "explicit-model", brief, {
      group: "w1",
      cwd: d.store.root,
      profile: "deep",
      model: "custom-override",
    });
    expect(explicit.model).toBe("custom-override");
    expect(w.panes.get(explicit.paneId)?.ran[0]).toStartWith("omo --model 'custom-override' 'Read your brief at ");
  });
});

describe("startLane fleet auto-wiring", () => {
  function setupFleet(probes: Record<string, { code: number; stdout: string; stderr?: string }>) {
    return setupWithExec((base) => async (cmd, argv, options) => {
      if (cmd === "hc" && argv[0] === "exec" && argv[1] === "--on") {
        const res = probes[argv[2] ?? ""];
        return res ? { stderr: "", ...res } : { code: 1, stdout: "", stderr: "unreachable" };
      }
      return base(cmd, argv, options);
    });
  }

  test("auto-selects healthiest fleet machine, injects DORI_MACHINE, and validates explicit --machine", async () => {
    const { w, d, lead, brief } = setupFleet({
      "busy-box": { code: 0, stdout: '{"load1":7.5,"cores":8,"memFreePct":50,"activeLanes":3}' },
      "healthy-box": { code: 0, stdout: '{"load1":1.0,"cores":8,"memFreePct":70,"activeLanes":0}' },
      "offline-box": { code: 1, stdout: "", stderr: "connection refused" },
    });
    addMachine(d.store.root, { name: "busy-box", maxLanes: 3, tags: ["mac"] });
    addMachine(d.store.root, { name: "healthy-box", maxLanes: 4, tags: ["mac", "ci"] });
    addMachine(d.store.root, { name: "offline-box", maxLanes: 4, tags: ["mac"] });

    const lane = await startLane(d, "fleet-auto", brief, { group: "w1", cwd: d.store.root });
    expect(lane.machine).toBe("healthy-box");
    expect(d.store.lane("fleet-auto")?.machine).toBe("healthy-box");
    expect(envMap(w.calls, "fleet-auto")["DORI_MACHINE"]).toBe("healthy-box");
    expect(lead.received.at(-1)).toBe(`[START fleet-auto] lane opened in ${lane.paneId} machine=healthy-box`);

    const local = await startLane(d, "explicit-local", brief, { group: "w1", cwd: d.store.root, machine: "local" });
    expect(local.machine).toBe("local");
    expect(envMap(w.calls, "explicit-local")["DORI_MACHINE"]).toBe("local");

    await expect(
      startLane(d, "bad-machine", brief, { group: "w1", cwd: d.store.root, machine: "ghost-box" }),
    ).rejects.toThrow(Refusal);
    expect(existsSync(d.store.briefPath("bad-machine"))).toBe(false);
  });

  test("refuses when all fleet machines are offline or busy, or fleetTag matches none", async () => {
    const { w, d, brief } = setupFleet({
      "full-box": { code: 0, stdout: '{"load1":1.0,"cores":8,"memFreePct":70,"activeLanes":2}' },
      "down-box": { code: 1, stdout: "", stderr: "timeout" },
    });
    addMachine(d.store.root, { name: "full-box", maxLanes: 2, tags: ["mac"] });
    addMachine(d.store.root, { name: "down-box", maxLanes: 4, tags: ["mac"] });

    await expect(startLane(d, "no-cap", brief, { group: "w1", cwd: d.store.root })).rejects.toThrow(
      /no eligible fleet machine/,
    );
    await expect(startLane(d, "no-tag", brief, { group: "w1", cwd: d.store.root, fleetTag: "gpu" })).rejects.toThrow(
      /no eligible fleet machine/,
    );
    expect(existsSync(d.store.briefPath("no-cap"))).toBe(false);
    expect(w.panes.size).toBe(1);
  });
});

describe("startLane vault secret IDs and proxy lifecycle", () => {
  test("injects active DORI_VAULT_SECRETS IDs and brief note without exposing raw secret values", async () => {
    const { w, d, lead, brief } = setup();
    const rawLive = "ghp_SUPER_SECRET_VALUE_12345";
    const rawRevoked = "rev_SECRET_VALUE_99999";
    setSecret(d.store.root, { id: "gh-token", value: rawLive, origins: ["https://api.github.com"] });
    setSecret(d.store.root, { id: "old-token", value: rawRevoked, origins: ["https://api.github.com"] });
    revokeSecret(d.store.root, "old-token");

    expect(activeVaultSecretIds(d.store.root)).toEqual(["gh-token"]);
    const lane = await startLane(d, "vault-ids", brief, { group: "w1", cwd: d.store.root });
    const env = envMap(w.calls, "vault-ids");
    expect(env["DORI_VAULT_SECRETS"]).toBe("gh-token");
    expect(env["DORI_VAULT_PROXY_URL"]).toBeUndefined();
    expect(env["DORI_VAULT_PROXY_TOKEN"]).toBeUndefined();

    const briefText = readFileSync(lane.brief, "utf8");
    expect(briefText).toContain(vaultBriefNote(d.doriCmd, ["gh-token"]));
    expect(briefText).toContain("dori vault fetch <id> <url>");
    const laneJson = readFileSync(join(d.store.root, "lanes", "vault-ids.json"), "utf8");
    const serialized = `${briefText}\n${laneJson}\n${JSON.stringify(w.calls)}\n${lead.received.join("\n")}`;
    expect(serialized).not.toContain(rawLive);
    expect(serialized).not.toContain(rawRevoked);
    expect(serialized).not.toContain("old-token");
  });

  test("starts proxy into env only, saves only vaultProxyPid, and stops proxy on done()", async () => {
    const killed: [number, string | number | undefined][] = [];
    killSpy = spyOn(process, "kill").mockImplementation((pid: number, sig?: string | number) => {
      killed.push([pid, sig]);
      return true;
    });

    const { w, d, lead, brief } = setup();
    const proxyToken = "tok_ephemeral_proxy_only_in_env";
    const lane = await startLane(d, "proxy-lane", brief, {
      group: "w1",
      cwd: d.store.root,
      vaultProxy: true,
      startProxy: async (laneKey) => {
        expect(laneKey).toBe("proxy-lane");
        return { url: "http://127.0.0.1:43210", token: proxyToken, pid: 98765 };
      },
    });

    const env = envMap(w.calls, "proxy-lane");
    expect(env["DORI_VAULT_PROXY_URL"]).toBe("http://127.0.0.1:43210");
    expect(env["DORI_VAULT_PROXY_TOKEN"]).toBe(proxyToken);
    expect(lane.vaultProxyPid).toBe(98765);

    const laneJson = readFileSync(join(d.store.root, "lanes", "proxy-lane.json"), "utf8");
    const briefText = readFileSync(lane.brief, "utf8");
    expect(laneJson).toContain('"vaultProxyPid": 98765');
    expect(laneJson).not.toContain(proxyToken);
    expect(briefText).not.toContain(proxyToken);
    expect(lead.received.join("\n")).not.toContain(proxyToken);

    w.panes.get(lane.paneId)!.status = "idle";
    await ready(d, "proxy-lane", "finished", ["https://github.com/o/r/pull/42"]);
    await done(d, "proxy-lane");
    expect(killed).toEqual([[98765, "SIGTERM"]]);
  });

  test("stops vault proxy when openSession fails and stopLaneVaultProxy ignores ESRCH", async () => {
    const killed: [number, string | number | undefined][] = [];
    killSpy = spyOn(process, "kill").mockImplementation((pid: number, sig?: string | number) => {
      killed.push([pid, sig]);
      if (pid === 77777) {
        const err = new Error("ESRCH") as NodeJS.ErrnoException;
        err.code = "ESRCH";
        throw err;
      }
      return true;
    });

    const { d, brief } = setupWithExec((base) => async (cmd, argv, options) => {
      if (cmd === "herdr" && argv[0] === "pane" && argv[1] === "run") {
        return { code: 1, stdout: "", stderr: "pane run failed" };
      }
      return base(cmd, argv, options);
    });

    await expect(
      startLane(d, "proxy-fail", brief, {
        group: "w1",
        cwd: d.store.root,
        vaultProxy: true,
        startProxy: async () => ({ url: "http://127.0.0.1:43211", token: "tok_cleanup_only", pid: 87654 }),
      }),
    ).rejects.toThrow();

    expect(killed).toEqual([[87654, "SIGTERM"]]);
    expect(d.store.lane("proxy-fail")).toBeUndefined();

    expect(() => stopLaneVaultProxy(undefined)).not.toThrow();
    expect(() => stopLaneVaultProxy(0)).not.toThrow();
    expect(() => stopLaneVaultProxy(77777)).not.toThrow();
  });
});

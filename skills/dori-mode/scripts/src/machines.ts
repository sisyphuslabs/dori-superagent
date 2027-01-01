import type { Exec } from "../../../../src/runtime/exec.ts";
import { hcCall, HcError } from "../../../../src/runtime/hc/exec.ts";
import type { GuardThresholds } from "./config.ts";
import { diskGb, sampleHost, sampleLoadMemory } from "./host-guard.ts";
import { canLaunch } from "./routing.ts";
import type { Runner } from "./run.ts";

const sampleMachine = async (run: Runner, name: string) => {
  const remote: Runner = (argv) =>
    run(["hc", "exec", "--on", name, "--timeout", "10", "--", ...argv], { timeoutMs: 15_000 });
  const cores = await remote(["getconf", "_NPROCESSORS_ONLN"]);
  const count = Number(cores.out);
  if (cores.code !== 0 || !/^\d+$/.test(cores.out.trim()) || !Number.isSafeInteger(count) || count < 1) return null;
  const s = await sampleLoadMemory(remote);
  if (!s.loadKnown || !s.memKnown) return null;
  const df = await remote(["df", "-k", "/"]);
  const diskFreeGb = diskGb(df.out);
  if (df.code !== 0 || !Number.isFinite(diskFreeGb)) return null;
  return { name, memFreePct: s.memFreePct, diskFreeGb, load: s.load1 / count };
};

const machineLines = async (run: Runner, guard: GuardThresholds, propose: boolean) => {
  const exec: Exec = async (cmd, argv) => {
    const { code, out, err } = await run([cmd, ...argv]);
    return { code, stdout: out, stderr: err };
  };
  const lines: string[] = [];
  const names: string[] = [];
  try {
    const rows = (await hcCall(exec, ["machine", "ls"]))["machines"];
    if (!Array.isArray(rows)) throw new Error("missing machines");
    for (const row of rows) {
      const name = row?.name;
      if (typeof name !== "string" || !name.trim()) throw new Error("missing name");
      names.push(name);
    }
    if (!names.length) lines.push("MACHINE none connected");
  } catch (e) {
    const reason = e instanceof HcError ? e.reason.split("\n")[0]?.slice(0, 120) : "invalid hc machine list";
    lines.push(`MACHINE none readable: ${reason}`);
    names.length = 0;
  }

  let best;
  if (names.length) {
    const terminals = await hcCall(exec, ["ls"]).then(
      (r) => r["terminals"],
      () => null,
    );
    const samples = await Promise.all(names.map((name) => sampleMachine(run, name)));
    for (const [i, s] of samples.entries()) {
      if (!s) {
        lines.push(`MACHINE ${names[i]} no answer`);
        continue;
      }
      const panes = Array.isArray(terminals)
        ? terminals.filter(
            (t) => t?.state === "live" && typeof t.address === "string" && t.address.startsWith(`${s.name}/`),
          ).length
        : -1;
      const reasons = [...canLaunch({ ...s, panes }, guard).reasons];
      const load = `load ${s.load.toFixed(1)} per core`;
      if (s.load >= 1) reasons.push(`${load} >= 1`);
      const memory = `memory ${s.memFreePct.toFixed(0)}% free`;
      const sessions = panes < 0 ? "sessions unknown" : `${panes} sessions`;
      const status = reasons.length ? `full: ${reasons.join(" | ")};` : "room:";
      lines.push(
        `MACHINE ${s.name} ${status} ${load}, ${memory}, disk ${s.diskFreeGb.toFixed(0)} GB free, ${sessions}`,
      );
      if (!reasons.length && (!best || s.memFreePct > best.free))
        best = { free: s.memFreePct, text: `${s.name}: ${memory}, ${load}` };
    }
  }
  if (propose)
    lines.push(
      best
        ? `PROPOSE ${best.text}; ask the owner before any work goes there`
        : "PROPOSE none: no connected machine is known to have room",
    );
  return lines;
};

export const launchReport = async (run: Runner, guard: GuardThresholds, machines: boolean) => {
  const v = canLaunch(await sampleHost(run), guard);
  const lines = [v.ok ? "CAN_LAUNCH" : `HOLD ${v.reasons.join(" | ")}`];
  if (machines) lines.push(...(await machineLines(run, guard, !v.ok)));
  return { lines, exitCode: v.ok ? 0 : 4 };
};

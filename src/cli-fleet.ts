import { need, one, USAGE, type Args } from "./cli-args.ts";
import {
  addMachine,
  listMachines,
  pickMachine,
  probeFleet,
  removeMachine,
  type FleetMachine,
  type MachineProbe,
} from "./fleet.ts";
import type { Deps } from "./harness.ts";
import { Refusal } from "./refusal.ts";

const parseTags = (raw: readonly string[] | undefined): string[] =>
  (raw ?? [])
    .flatMap((part) => part.split(","))
    .map((tag) => tag.trim())
    .filter((tag) => tag.length > 0);

const parseNumberFlag = (a: Args, flag: string): number | undefined => {
  const raw = one(a, flag);
  if (raw === undefined) return undefined;
  if (!raw.trim()) throw new Refusal(`--${flag} must be a number`);
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Refusal(`--${flag} must be a number`);
  return value;
};

const formatMachineRow = (m: FleetMachine): string => {
  const state = m.enabled ? "enabled" : "disabled";
  const maxLoad = m.maxLoad !== undefined ? ` load<=${m.maxLoad}` : "";
  const tags = m.tags.length > 0 ? ` tags=${m.tags.join(",")}` : "";
  const head = `${m.name.padEnd(20)} ${m.kind.padEnd(6)} ${state.padEnd(8)}`;
  return `${head} lanes=${m.maxLanes} mem>=${m.minMemFreePct}%${maxLoad}${tags}`;
};

const formatProbeRow = (p: MachineProbe): string => {
  if (!p.online) {
    return `${p.name.padEnd(20)} ${p.kind.padEnd(6)} OFFLINE  ${p.reason ?? "offline"}`;
  }
  const state = p.eligible ? "ELIGIBLE" : "SKIP";
  const load = `${(p.load1 ?? 0).toFixed(2)}/${p.cores ?? 0}`;
  const tail = p.reason ? ` (${p.reason})` : "";
  const head = `${p.name.padEnd(20)} ${p.kind.padEnd(6)} ${state.padEnd(8)}`;
  return `${head} load=${load} mem=${p.memFreePct ?? 0}% lanes=${p.activeLanes ?? 0}/${p.maxLanes}${tail}`;
};

export async function runFleet(d: Deps, a: Args, sub: string | undefined): Promise<number> {
  const json = one(a, "json") === "true";
  switch (sub) {
    case "add": {
      const name = need(a.pos[2], "machine name");
      const kind = one(a, "local") === "true" ? "local" : "hc";
      const enabled = one(a, "disabled") !== "true";
      const maxLanes = parseNumberFlag(a, "max-lanes");
      const minMemFreePct = parseNumberFlag(a, "min-mem");
      const maxLoad = parseNumberFlag(a, "max-load");
      const rawTags = a.flags.get("tags");
      const machine = addMachine(d.store.root, {
        name,
        kind,
        enabled,
        ...(maxLanes !== undefined ? { maxLanes } : {}),
        ...(minMemFreePct !== undefined ? { minMemFreePct } : {}),
        ...(maxLoad !== undefined ? { maxLoad } : {}),
        ...(rawTags !== undefined ? { tags: parseTags(rawTags) } : {}),
      });
      if (json) {
        console.log(JSON.stringify(machine));
      } else {
        const loadPart = machine.maxLoad !== undefined ? ` maxLoad=${machine.maxLoad}` : "";
        const disabledPart = machine.enabled ? "" : " disabled";
        const tagsPart = machine.tags.length > 0 ? ` tags=${machine.tags.join(",")}` : "";
        const base = `FLEET_ADDED ${machine.name} kind=${machine.kind}`;
        console.log(
          `${base} maxLanes=${machine.maxLanes} minMem=${machine.minMemFreePct}%${loadPart}${disabledPart}${tagsPart}`,
        );
      }
      return 0;
    }
    case "list": {
      const machines = listMachines(d.store.root);
      if (json) {
        console.log(JSON.stringify(machines));
      } else {
        for (const m of machines) console.log(formatMachineRow(m));
      }
      return 0;
    }
    case "remove": {
      const name = need(a.pos[2], "machine name");
      const removed = removeMachine(d.store.root, name);
      console.log(json ? JSON.stringify(removed) : `FLEET_REMOVED ${removed.name}`);
      return 0;
    }
    case "probe": {
      const tag = one(a, "tag");
      const probes = await probeFleet(d, tag !== undefined ? { tag } : undefined);
      if (json) {
        console.log(JSON.stringify(probes));
      } else {
        for (const p of probes) console.log(formatProbeRow(p));
      }
      return 0;
    }
    case "pick": {
      const tag = one(a, "tag");
      const probes = await probeFleet(d, tag !== undefined ? { tag } : undefined);
      const result = pickMachine(probes);
      if (!result.ok) throw new Refusal(result.reason);
      if (json) {
        console.log(JSON.stringify(result));
      } else {
        const m = result.machine;
        const load = `${(m.load1 ?? 0).toFixed(2)}/${m.cores ?? 0}`;
        console.log(
          `FLEET_PICK ${m.name} load=${load} mem=${m.memFreePct ?? 0}% lanes=${m.activeLanes ?? 0}/${m.maxLanes}`,
        );
      }
      return 0;
    }
    default: {
      const detail = sub === undefined ? "missing fleet subcommand" : `unknown fleet command ${sub}`;
      throw new Refusal(`${detail} (expected: add, list, remove, probe, pick)\n\n${USAGE}`);
    }
  }
}

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DEFAULT_CONCURRENCY, mapConcurrent } from "./concurrency.ts";
import type { Deps } from "./harness.ts";
import { Refusal } from "./refusal.ts";

export type FleetMachine = {
  readonly name: string;
  readonly kind: "local" | "hc";
  readonly maxLoad?: number;
  readonly minMemFreePct: number;
  readonly maxLanes: number;
  readonly tags: readonly string[];
  readonly enabled: boolean;
};

export type MachineProbe = {
  readonly name: string;
  readonly kind: "local" | "hc";
  readonly online: boolean;
  readonly eligible: boolean;
  readonly reason?: string;
  readonly load1?: number;
  readonly cores?: number;
  readonly memFreePct?: number;
  readonly activeLanes?: number;
  readonly maxLanes: number;
  readonly tags: readonly string[];
};

export type PickResult =
  | { readonly ok: true; readonly machine: MachineProbe; readonly probes: readonly MachineProbe[] }
  | { readonly ok: false; readonly reason: string; readonly probes: readonly MachineProbe[] };

type AddMachineInput = {
  readonly name: string;
  readonly kind?: "local" | "hc";
  readonly maxLoad?: number;
  readonly minMemFreePct?: number;
  readonly maxLanes?: number;
  readonly tags?: readonly string[];
  readonly enabled?: boolean;
};

type ProbeMetrics = {
  readonly load1: number;
  readonly cores: number;
  readonly memFreePct: number;
  readonly activeLanes: number;
};

const MACHINE_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,60}$/;
let tmpSeq = 0;

const REMOTE_PROBE_CMD = [
  'PATH="$PATH:/usr/sbin:/sbin"',
  "l=$(uptime | awk -F'load average[s]*:' '{print $2}' | " +
    "awk -F'[, ]+' '{for(i=1;i<=NF;i++)if($i!=\"\"){print $i;exit}}')",
  "c=$(nproc 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || echo 1)",
  "m=$(sysctl -n kern.memorystatus_level 2>/dev/null || " +
    "awk '/MemTotal/{t=$2}/MemAvailable/{a=$2}END{if(t>0)printf \"%d\",(a*100)/t;else print 0}' " +
    "/proc/meminfo 2>/dev/null || echo 0)",
  'h="$DORI_HOME"; [ -n "$h" ] || h="$HOME/.dori"',
  'a=0; if [ -d "$h/lanes" ]; then for f in "$h/lanes"/*.json; do [ -f "$f" ] || continue; ' +
    'grep -Eq \'"status"[[:space:]]*:[[:space:]]*"(done|lost)"\' "$f" || a=$((a+1)); done; fi',
  '[ -n "$l" ] || l=0',
  'printf \'{"load1":%s,"cores":%s,"memFreePct":%s,"activeLanes":%s}\\n\' "$l" "$c" "$m" "$a"',
].join("; ");

const fleetPath = (root: string): string => join(root, "fleet.json");
const lexCompare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const isFiniteNonNeg = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

const atomicWrite = (path: string, content: string): void => {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${tmpSeq++}.tmp`;
  writeFileSync(tmp, content, "utf8");
  renameSync(tmp, path);
};

const validateName = (name: string): string => {
  if (!MACHINE_NAME_RE.test(name)) {
    throw new Refusal(`invalid machine name ${JSON.stringify(name)}: must match ${MACHINE_NAME_RE}`);
  }
  return name;
};

const normalizeTags = (tags: readonly string[] | undefined): string[] => [
  ...new Set((tags ?? []).map((t) => t.trim()).filter(Boolean)),
];

const saveMachines = (root: string, machines: readonly FleetMachine[]): void => {
  const sorted = [...machines].sort((a, b) => lexCompare(a.name, b.name));
  atomicWrite(fleetPath(root), JSON.stringify(sorted, null, 2) + "\n");
};

export function listMachines(root: string): FleetMachine[] {
  const path = fleetPath(root);
  if (!existsSync(path)) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Refusal(`invalid fleet config ${path}: invalid JSON`);
  }
  if (!Array.isArray(raw)) throw new Refusal(`invalid fleet config ${path}: expected JSON array`);
  return (raw as FleetMachine[]).slice().sort((a, b) => lexCompare(a.name, b.name));
}

export function addMachine(root: string, input: AddMachineInput): FleetMachine {
  const name = validateName(input.name);
  const kind = input.kind ?? "hc";
  if (kind !== "local" && kind !== "hc") throw new Refusal(`invalid machine kind ${JSON.stringify(kind)}`);
  const minMemFreePct = input.minMemFreePct ?? 10;
  if (!Number.isFinite(minMemFreePct) || minMemFreePct < 0 || minMemFreePct > 100) {
    throw new Refusal("minMemFreePct must be a number between 0 and 100");
  }
  const maxLanes = input.maxLanes ?? 3;
  if (!Number.isInteger(maxLanes) || maxLanes < 1) throw new Refusal("maxLanes must be an integer >= 1");
  const maxLoad = input.maxLoad;
  if (maxLoad !== undefined && (!Number.isFinite(maxLoad) || maxLoad <= 0)) {
    throw new Refusal("maxLoad must be a number > 0");
  }
  const machine: FleetMachine = {
    name,
    kind,
    ...(maxLoad !== undefined ? { maxLoad } : {}),
    minMemFreePct,
    maxLanes,
    tags: normalizeTags(input.tags),
    enabled: input.enabled ?? true,
  };
  saveMachines(root, [...listMachines(root).filter((m) => m.name !== name), machine]);
  return machine;
}

export function removeMachine(root: string, name: string): FleetMachine {
  const valid = validateName(name);
  const machines = listMachines(root);
  const found = machines.find((m) => m.name === valid);
  if (!found) throw new Refusal(`machine not found: ${valid}`);
  saveMachines(
    root,
    machines.filter((m) => m.name !== valid),
  );
  return found;
}

const parseProbeJson = (stdout: string): ProbeMetrics | undefined => {
  const trimmed = stdout.trim();
  if (!trimmed) return undefined;
  const lastJson = trimmed
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.startsWith("{"))
    .at(-1);
  for (const text of lastJson && lastJson !== trimmed ? [trimmed, lastJson] : [trimmed]) {
    try {
      const obj = JSON.parse(text) as Record<string, unknown>;
      if (!obj || typeof obj !== "object" || Array.isArray(obj)) continue;
      const { load1, cores, memFreePct, activeLanes } = obj;
      if (isFiniteNonNeg(load1) && isFiniteNonNeg(cores) && isFiniteNonNeg(activeLanes)) {
        if (isFiniteNonNeg(memFreePct) && memFreePct <= 100) return { load1, cores, memFreePct, activeLanes };
      }
    } catch {}
  }
  return undefined;
};

const evaluateProbe = (m: FleetMachine, metrics: ProbeMetrics): MachineProbe => {
  const reasons: string[] = [];
  const loadLimit = m.maxLoad ?? metrics.cores;
  if (metrics.activeLanes >= m.maxLanes) reasons.push(`lanes full (${metrics.activeLanes}/${m.maxLanes})`);
  if (metrics.memFreePct < m.minMemFreePct) reasons.push(`low mem (${metrics.memFreePct}% < ${m.minMemFreePct}%)`);
  if (metrics.load1 > loadLimit) reasons.push(`high load (${metrics.load1.toFixed(2)} > ${loadLimit})`);
  return {
    name: m.name,
    kind: m.kind,
    online: true,
    eligible: reasons.length === 0,
    ...(reasons.length > 0 ? { reason: reasons.join("; ") } : {}),
    ...metrics,
    maxLanes: m.maxLanes,
    tags: m.tags,
  };
};

const offlineProbe = (m: FleetMachine, detail: string): MachineProbe => ({
  name: m.name,
  kind: m.kind,
  online: false,
  eligible: false,
  reason: `offline: ${detail.replace(/\s+/g, " ").trim().slice(0, 120) || "unreachable"}`,
  maxLanes: m.maxLanes,
  tags: m.tags,
});

async function probeOne(d: Deps, m: FleetMachine): Promise<MachineProbe> {
  try {
    if (m.kind === "local") {
      const activeLanes = d.store.lanes().filter((l) => l.status !== "done" && l.status !== "lost").length;
      return evaluateProbe(m, { ...d.host(), activeLanes });
    }
    const res = await d.exec("hc", ["exec", "--on", m.name, "--timeout", "10", "--", "sh", "-c", REMOTE_PROBE_CMD]);
    if (res.code !== 0) {
      return offlineProbe(m, (res.stderr || res.stdout).trim().split("\n")[0] || `exit ${res.code}`);
    }
    const metrics = parseProbeJson(res.stdout);
    return metrics ? evaluateProbe(m, metrics) : offlineProbe(m, "invalid probe JSON");
  } catch (err) {
    return offlineProbe(m, err instanceof Error ? err.message : String(err));
  }
}

export async function probeFleet(d: Deps, opts?: { readonly tag?: string }): Promise<MachineProbe[]> {
  const tag = opts?.tag?.trim();
  const targets = listMachines(d.store.root).filter((m) => m.enabled && (!tag || m.tags.includes(tag)));
  return mapConcurrent(targets, DEFAULT_CONCURRENCY, (m) => probeOne(d, m));
}

const loadRatio = (p: MachineProbe): number => (p.load1 ?? 0) / Math.max(1, p.cores ?? 1);

export function pickMachine(probes: readonly MachineProbe[]): PickResult {
  const eligible = probes.filter((p) => p.online && p.eligible);
  if (eligible.length === 0) {
    if (probes.length === 0) return { ok: false, reason: "no enabled fleet machines matched", probes };
    const summary = probes.map((p) => `${p.name}: ${p.reason ?? (p.online ? "ineligible" : "offline")}`).join("; ");
    return { ok: false, reason: `no eligible machine (${summary})`, probes };
  }
  const ranked = [...eligible].sort(
    (a, b) =>
      loadRatio(a) - loadRatio(b) ||
      (a.activeLanes ?? 0) - (b.activeLanes ?? 0) ||
      (b.memFreePct ?? 0) - (a.memFreePct ?? 0) ||
      lexCompare(a.name, b.name),
  );
  return { ok: true, machine: ranked[0]!, probes };
}

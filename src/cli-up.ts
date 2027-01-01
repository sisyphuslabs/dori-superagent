import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_CONCURRENCY, mapConcurrent } from "./concurrency.ts";
import { shq } from "./delivery.ts";
import { prompt, type Deps } from "./harness.ts";
import { refText } from "./refs.ts";
import { leadPrompt, leadAgent } from "./lead-profile.ts";
import { groupId } from "./runtime/group.ts";
import {
  openSession,
  type AgentStatus,
  type RuntimeKind,
  type SessionRef,
  type TerminalKind,
} from "./runtime/types.ts";
import { RuntimeChoiceError, type RuntimeSource } from "./runtime/select.ts";
import type { Lane, LaneStatus, Role } from "./store-types.ts";

function renderPrompt(d: Deps, name: string): string {
  const dir = join(d.store.root, "prompts");
  mkdirSync(dir, { recursive: true });
  const src = name === "lead.md" ? leadPrompt(d) : prompt(name, { dori: d.doriCmd });
  const out = join(dir, name);
  writeFileSync(out, src);
  return out;
}

/**
 * Opens lead, duty, the duty loop and the hourly loop on the selected runtime and registers all four roles. herdr: the
 * lead is a new workspace's root pane, duty a tab in it, the loops splits below duty. hc: four terminals labelled with
 * this home's group.
 */
export async function up(d: Deps, cwd: string): Promise<void> {
  const rt = d.runtimes.default;
  const env = { DORI_HOME: d.store.root };
  const agent = (name: string) =>
    `${name === "lead.md" ? leadAgent(d) : d.agentCmd} --append-system-prompt ${shq(renderPrompt(d, name))}`;
  // herdr ignores the group of a workspace-root session and reports the new workspace as the lead ref's group.
  const lead = await openSession(
    rt,
    { name: "dori", role: "lead", container: "workspace-root", cwd, env: {}, group: groupId(d.store.root) },
    agent("lead.md"),
  );
  d.store.setRole("lead", lead);
  const group = lead.group;
  const inGroup = group === undefined ? {} : { group };
  const duty = await openSession(
    rt,
    { name: "duty", role: "duty", container: "tab", cwd, env, ...inGroup },
    agent("duty.md"),
  );
  d.store.setRole("duty", duty);
  const loop = await openSession(
    rt,
    { name: "duty-loop", role: "duty-loop", container: "split-below", near: duty, cwd, env, ...inGroup },
    `${d.doriCmd} duty --interval 60`,
  );
  d.store.setRole("duty-loop", loop);
  const hourlyEnv = rt.kind === "herdr" && group !== undefined ? { ...env, HERDR_WORKSPACE_ID: group } : env;
  const hourly = await openSession(
    rt,
    { name: "hourly-loop", role: "hourly-loop", container: "split-below", near: loop, cwd, env: hourlyEnv, ...inGroup },
    `${d.doriCmd} loop`,
  );
  d.store.setRole("hourly-loop", hourly);
  console.log(
    `UP runtime=${rt.kind} lead=${refText(lead)} duty=${refText(duty)} loop=${refText(loop)} hourly=${refText(hourly)} home=${d.store.root}`,
  );
}

type LiveProbe = { status: AgentStatus; shellInFront: boolean; agent?: string } | { error: string };
type RuntimeSnapshot = { kind: TerminalKind; source: RuntimeSource } | { error: string };
type RoleSnapshot = { ref: string; queued: number; live?: LiveProbe };
type LaneSnapshot = {
  key: string;
  status: LaneStatus;
  runtime: RuntimeKind;
  ref: string;
  cwd: string;
  ageMinutes: number;
  nudges: number;
  queued: number;
  lastLog?: { kind: Lane["log"][number]["kind"]; text: string; at: number };
  live?: LiveProbe;
};

export type StatusSnapshot = {
  home: string;
  runtime: RuntimeSnapshot;
  roles: Partial<Record<Role, RoleSnapshot>>;
  lanes: LaneSnapshot[];
  backlog: { open: number; decide: number; running: number; done: number; dropped: number };
  stopped: { duty?: { at: number; reason: string }; loop?: { at: number; reason: string } };
};

const isOpenLane = (laneStatus: LaneStatus): boolean => laneStatus !== "done" && laneStatus !== "lost";

function runtimeInfo(d: Deps): RuntimeSnapshot {
  try {
    const c = d.choice();
    return { kind: c.kind, source: c.source };
  } catch (e) {
    if (e instanceof RuntimeChoiceError) return { error: e.message };
    throw e;
  }
}

/** The runtime line first (a runtime that cannot be chosen is shown, not thrown; a bad setting still throws). */
function runtimeLine(d: Deps): string {
  const r = runtimeInfo(d);
  return "error" in r ? `RUNTIME unset: ${r.error}` : `RUNTIME ${r.kind} (from ${r.source})`;
}

async function probeOne(d: Deps, ref: SessionRef): Promise<LiveProbe> {
  try {
    const p = await d.runtimes.for(ref).probe(ref);
    return { status: p.status, shellInFront: p.shellInFront, ...(p.agent !== undefined ? { agent: p.agent } : {}) };
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
}

async function probeLive(d: Deps, roles: Partial<Record<Role, SessionRef>>, lanes: readonly Lane[]) {
  const targets: ({ kind: "role"; role: Role; ref: SessionRef } | { kind: "lane"; key: string; ref: SessionRef })[] = [
    ...Object.entries(roles)
      .filter((e): e is [Role, SessionRef] => e[1] !== undefined)
      .map(([role, ref]) => ({ kind: "role" as const, role, ref })),
    ...lanes.filter((l) => isOpenLane(l.status)).map((l) => ({ kind: "lane" as const, key: l.key, ref: l.sessionRef })),
  ];
  const results = await mapConcurrent(targets, DEFAULT_CONCURRENCY, (t) => probeOne(d, t.ref));
  const roleLive = new Map<Role, LiveProbe>();
  const laneLive = new Map<string, LiveProbe>();
  results.forEach((r, i) => {
    const t = targets[i];
    if (t?.kind === "role") roleLive.set(t.role, r);
    else if (t) laneLive.set(t.key, r);
  });
  return { roleLive, laneLive };
}

function backlogCounts(d: Deps): StatusSnapshot["backlog"] {
  const counts = { open: 0, decide: 0, running: 0, done: 0, dropped: 0 };
  for (const item of d.store.items()) {
    counts[item.status] += 1;
    if (item.status === "open" && item.decision) counts.decide += 1;
  }
  return counts;
}

function buildSnapshot(
  d: Deps,
  roles: Partial<Record<Role, SessionRef>>,
  lanes: readonly Lane[],
  roleLive: ReadonlyMap<Role, LiveProbe>,
  laneLive: ReadonlyMap<string, LiveProbe>,
): StatusSnapshot {
  const now = d.now();
  const rolesSnapshot: Partial<Record<Role, RoleSnapshot>> = {};
  for (const [role, ref] of Object.entries(roles)) {
    if (ref === undefined) continue;
    const key = role as Role;
    const live = roleLive.get(key);
    rolesSnapshot[key] = { ref: refText(ref), queued: d.store.queued(ref).length, ...(live ? { live } : {}) };
  }
  const lanesSnapshot: LaneSnapshot[] = lanes.map((l) => {
    const last = l.log.at(-1);
    const live = laneLive.get(l.key);
    return {
      key: l.key,
      status: l.status,
      runtime: l.sessionRef.runtime,
      ref: refText(l.sessionRef),
      cwd: l.cwd,
      ageMinutes: Math.round((now - l.lastActivityAt) / 60_000),
      nudges: l.nudges,
      queued: d.store.queued(l.sessionRef).length,
      ...(last ? { lastLog: { kind: last.kind, text: last.text, at: last.at } } : {}),
      ...(live ? { live } : {}),
    };
  });
  const dutyStop = d.store.stop("duty");
  const loopStop = d.store.stop("loop");
  return {
    home: d.store.root,
    runtime: runtimeInfo(d),
    roles: rolesSnapshot,
    lanes: lanesSnapshot,
    backlog: backlogCounts(d),
    stopped: { ...(dutyStop ? { duty: dutyStop } : {}), ...(loopStop ? { loop: loopStop } : {}) },
  };
}

const liveTag = (live: LiveProbe | undefined): string =>
  live === undefined ? "" : "error" in live ? "[live:error]" : `[live:${live.status}]`;

function printStatusText(
  d: Deps,
  roles: Partial<Record<Role, SessionRef>>,
  lanes: readonly Lane[],
  roleLive: ReadonlyMap<Role, LiveProbe> = new Map(),
  laneLive: ReadonlyMap<string, LiveProbe> = new Map(),
): void {
  console.log(runtimeLine(d));
  const show = (role: Role) => {
    const ref = roles[role];
    return ref ? `${refText(ref)}${liveTag(roleLive.get(role))}` : "-";
  };
  console.log(`lead=${show("lead")} duty=${show("duty")} home=${d.store.root}`);
  for (const l of lanes) {
    const last = l.log.at(-1);
    const age = Math.round((d.now() - l.lastActivityAt) / 60_000);
    const detail = last ? `${last.kind}: ${last.text.slice(0, 60)}` : "";
    const tag = liveTag(laneLive.get(l.key));
    const tail = tag ? (detail ? `${detail} ${tag}` : tag) : detail;
    console.log(
      `${l.key.padEnd(24)} ${l.status.padEnd(8)} ${l.sessionRef.runtime.padEnd(5)} ${refText(l.sessionRef).padEnd(14)} active ${age}m ago  ${tail}`,
    );
  }
}

export function status(d: Deps): void {
  printStatusText(d, d.store.roles(), d.store.lanes());
}

export async function statusAsync(d: Deps, opts: { json?: boolean; live?: boolean } = {}): Promise<void> {
  if (!opts.json && !opts.live) {
    status(d);
    return;
  }
  const roles = d.store.roles();
  const lanes = d.store.lanes();
  const { roleLive, laneLive } = opts.live
    ? await probeLive(d, roles, lanes)
    : { roleLive: new Map<Role, LiveProbe>(), laneLive: new Map<string, LiveProbe>() };
  if (opts.json) {
    console.log(JSON.stringify(buildSnapshot(d, roles, lanes, roleLive, laneLive), null, 2));
    return;
  }
  printStatusText(d, roles, lanes, roleLive, laneLive);
}

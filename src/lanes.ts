import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { shq } from "./delivery.ts";
import { listMachines, pickMachine, probeFleet } from "./fleet.ts";
import { prompt, type Deps } from "./harness.ts";
import { runHook } from "./hooks.ts";
import { settled, tellLead, type SendResult } from "./inbox.ts";
import { inboxList } from "./inbox-held.ts";
import {
  activeVaultSecretIds,
  spawnLaneVaultProxy,
  stopLaneVaultProxy,
  vaultBriefNote,
  type LaneVaultProxy,
} from "./lane-vault.ts";
import { selectConfiguredModel } from "./model-dispatch.ts";
import type { WorkProfile } from "./models.ts";
import { Refusal } from "./refusal.ts";
import { refText } from "./refs.ts";
import { groupId } from "./runtime/group.ts";
import { openSession, type SessionRef } from "./runtime/types.ts";
import { KEY_RE, reservedKey, type Lane } from "./store-types.ts";

async function resolveLaneMachine(d: Deps, opts: { machine?: string; fleetTag?: string }): Promise<string | undefined> {
  const configured = listMachines(d.store.root);
  if (opts.machine !== undefined) {
    if (opts.machine !== "local" && !configured.some((m) => m.name === opts.machine)) {
      throw new Refusal(`unknown fleet machine: ${opts.machine}`);
    }
    return opts.machine;
  }
  if (opts.fleetTag !== undefined || configured.length > 0) {
    const picked = pickMachine(await probeFleet(d, opts.fleetTag ? { tag: opts.fleetTag } : {}));
    if (!picked.ok) throw new Refusal(`no eligible fleet machine: ${picked.reason}`);
    return picked.machine.name;
  }
  return undefined;
}

export async function startLane(
  d: Deps,
  key: string,
  briefFile: string,
  opts: {
    cwd?: string;
    group?: string;
    model?: string;
    profile?: WorkProfile;
    machine?: string;
    fleetTag?: string;
    vaultProxy?: boolean;
    startProxy?: (laneKey: string) => Promise<LaneVaultProxy>;
  } = {},
): Promise<Lane> {
  if (!KEY_RE.test(key)) throw new Refusal(`lane key must match ${KEY_RE}`);
  const reserved = reservedKey(key);
  if (reserved) throw new Refusal(reserved);
  const existing = d.store.lane(key);
  if (existing && existing.status !== "done" && existing.status !== "lost")
    throw new Refusal(`lane ${key} is already open in ${refText(existing.sessionRef)}`);
  const cwd = resolve(opts.cwd ?? process.cwd());
  // Checked before anything is written or opened: a missing brief was a raw ENOENT, and a missing cwd went on to the runtime.
  if (!existsSync(briefFile)) throw new Refusal(`no brief file ${briefFile}`);
  const rt = d.runtimes.default;
  const machine = await resolveLaneMachine(d, {
    ...(opts.machine !== undefined ? { machine: opts.machine } : {}),
    ...(opts.fleetTag !== undefined ? { fleetTag: opts.fleetTag } : {}),
  });
  const remoteHc = rt.kind === "hc" && machine !== undefined && machine !== "local";
  if (!remoteHc && !statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw new Refusal(`no directory ${cwd}`);
  const pickedModel = selectConfiguredModel(d.store.root, {
    ...(opts.model ? { explicit: opts.model } : {}),
    ...(opts.profile ? { profile: opts.profile } : {}),
    now: d.now(),
  });

  const secretIds = activeVaultSecretIds(d.store.root);
  const briefPath = d.store.briefPath(key);
  const footer = prompt("lane-footer.md", { key, dori: d.doriCmd });
  const vaultNote = secretIds.length > 0 ? `\n\n${vaultBriefNote(d.doriCmd, secretIds)}` : "";
  const renderedBrief = `${readFileSync(briefFile, "utf8").trimEnd()}\n\n${footer}${vaultNote}`;
  await Bun.write(briefPath, renderedBrief);

  const remoteBrief = `.dori/briefs/${key}.md`;
  if (remoteHc) {
    const sync = await d.exec("hc", ["file", "write", "--on", machine, remoteBrief], { stdin: renderedBrief });
    if (sync.code !== 0) {
      const detail = (sync.stderr || sync.stdout).trim() || `exit ${sync.code}`;
      throw new Refusal(`failed to sync brief to ${machine}: ${detail}`);
    }
  }

  // The group is the caller's own when it runs in a session of the selected runtime (a lane opened from the lead's
  // workspace stays there); otherwise herdr gets a new "dori" workspace and hc this home's group label.
  const self = d.runtimes.selfAny(process.env);
  const group =
    opts.group ??
    (self?.runtime === rt.kind ? self.group : undefined) ??
    (rt.kind === "herdr" ? await rt.createGroup("dori", cwd) : groupId(d.store.root));
  const env: Record<string, string> = { DORI_LANE: key, DORI_HOME: d.store.root };
  if (machine !== undefined) env["DORI_MACHINE"] = machine;
  if (secretIds.length > 0) env["DORI_VAULT_SECRETS"] = secretIds.join(",");
  const proxy =
    opts.vaultProxy === true ? await (opts.startProxy ?? ((k) => spawnLaneVaultProxy(d, k)))(key) : undefined;
  if (proxy) {
    env["DORI_VAULT_PROXY_URL"] = proxy.url;
    env["DORI_VAULT_PROXY_TOKEN"] = proxy.token;
  }

  const kickoffBrief = remoteHc ? remoteBrief : briefPath;
  const kickoff = `Read your brief at ${kickoffBrief} and execute it. Your lane key is ${key}.`;
  const cmd = pickedModel.model
    ? `${d.agentCmd} --model ${shq(pickedModel.model)} ${shq(kickoff)}`
    : `${d.agentCmd} ${shq(kickoff)}`;
  const sessionCwd = remoteHc ? (opts.cwd ?? "") : cwd;
  let ref: SessionRef;
  try {
    ref = await openSession(
      rt,
      { name: key, role: "lane", container: "tab", cwd: sessionCwd, env, group, ...(remoteHc ? { machine } : {}) },
      cmd,
    );
  } catch (err) {
    stopLaneVaultProxy(proxy?.pid);
    throw err;
  }

  const now = d.now();
  const lane: Lane = {
    key,
    sessionRef: ref,
    paneId: ref.id,
    tabId: ref.container ?? "",
    brief: briefPath,
    cwd: sessionCwd,
    ...(pickedModel.model ? { model: pickedModel.model } : {}),
    ...(machine !== undefined ? { machine } : {}),
    ...(proxy ? { vaultProxyPid: proxy.pid } : {}),
    status: "working",
    createdAt: now,
    lastActivityAt: now,
    nudges: 0,
    log: [{ at: now, kind: "start", text: briefFile }],
  };
  d.store.saveLane(lane);
  const machineNote = machine !== undefined ? ` machine=${machine}` : "";
  await tellLead(d, `[START ${key}] lane opened in ${refText(ref)}${machineNote}`, key);
  const open = d.store.lanes().filter((l) => l.status === "working" || l.status === "waiting").length;
  d.usage.record({ name: "dori.lane_started", open_lanes: Math.min(open, 1000) });
  return lane;
}

function openLane(d: Deps, key: string): Lane {
  const lane = d.store.lane(key);
  if (!lane) throw new Refusal(`no lane ${key}`);
  if (lane.status === "done" || lane.status === "lost") throw new Refusal(`lane ${key} is ${lane.status}`);
  return lane;
}

export async function report(
  d: Deps,
  key: string,
  text: string,
  status?: "working" | "waiting",
): Promise<SendResult | undefined> {
  const lane = openLane(d, key);
  const now = d.now();
  lane.log.push({ at: now, kind: "report", text });
  lane.lastActivityAt = now;
  lane.nudges = 0;
  if (status) lane.status = status;
  d.store.saveLane(lane);
  void runHook(d, "onReport", { key, text, evidence: "" });
  return settled(tellLead(d, `[REPORT ${key}${status === "waiting" ? " WAITING" : ""}] ${text}`, key));
}

export async function ready(
  d: Deps,
  key: string,
  text: string,
  evidence: readonly string[],
): Promise<SendResult | undefined> {
  if (evidence.length === 0) throw new Refusal("READY needs at least one --evidence link (a PR, a receipt, a file)");
  // --evidence "$PR_URL" with PR_URL unset would mark the lane ready on an empty link.
  if (evidence.some((e) => !e.trim())) throw new Refusal("READY --evidence is empty: give a PR, a receipt or a file");
  if (!text.trim()) throw new Refusal("READY needs the final answer text");
  const lane = openLane(d, key);
  const unread = unreadRefusal(d, key);
  if (unread) throw new Refusal(unread);
  const now = d.now();
  lane.status = "ready";
  lane.final = { text, evidence: [...evidence], at: now };
  lane.lastActivityAt = now;
  lane.log.push({ at: now, kind: "ready", text });
  d.store.saveLane(lane);
  const sent = await settled(tellLead(d, `[READY ${key}] ${text}\nevidence: ${evidence.join(" ")}`, key));
  void runHook(d, "onReady", { key, text, evidence: evidence.join(" ") });
  d.usage.record({
    name: "dori.lane_ready",
    evidence_count: Math.min(evidence.length, 100),
    lane_minutes: Math.min(Math.floor((now - lane.createdAt) / 60_000), 10_080),
  });
  return sent;
}

/**
 * A message leaves a session's inbox only once it is delivered, so anything still in the lane's inbox is a message the
 * lane has not read: READY would answer without it. Queued and typed entries arrive when the pane goes idle; a held one
 * may or may not have arrived, and only the lane knows which.
 */
function unreadRefusal(d: Deps, key: string): string | undefined {
  const { paneId, entries } = inboxList(d, key);
  if (entries.length === 0) return undefined;
  const lines = entries.map((e) => {
    const line = `  ${e.index} ${e.state} from ${e.from} queued ${new Date(e.at).toISOString()} ${e.preview}`;
    return e.state === "held"
      ? `${line}\n    if it reached you: dori inbox ack ${paneId} ${e.index}; if not: dori inbox resend ${paneId} ${e.index}`
      : line;
  });
  return (
    `READY refused: ${entries.length} message(s) sent to lane ${key} have not been read yet:\n${lines.join("\n")}\n` +
    "End this turn so they are delivered (they arrive when your pane is idle), act on them, then send READY again."
  );
}

export async function done(d: Deps, key: string): Promise<void> {
  const lane = d.store.lane(key);
  if (!lane) throw new Refusal(`no lane ${key}`);
  if (lane.status !== "ready") throw new Refusal(`lane ${key} is ${lane.status}, not ready: no final answer recorded`);
  const rt = d.runtimes.for(lane.sessionRef);
  const { status: st } = await rt.probe(lane.sessionRef);
  if (st === "working" || st === "blocked" || st === "error")
    throw new Refusal(`lane ${key} pane is ${st}; let it finish first`);
  if (st !== "gone") await rt.close(lane.sessionRef);
  stopLaneVaultProxy(lane.vaultProxyPid);
  lane.status = "done";
  lane.log.push({ at: d.now(), kind: "done", text: "closed by lead" });
  d.store.saveLane(lane);
}

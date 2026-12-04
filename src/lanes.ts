import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { shq } from "./delivery.ts";
import { chatLanes, prompt, type Deps } from "./harness.ts";
import { settled, tellLead, type SendResult } from "./inbox.ts";
import { inboxList } from "./inbox-held.ts";
import { PaneBusy, Refusal } from "./refusal.ts";
import { runHook } from "./hooks.ts";
import { refText } from "./refs.ts";
import { groupId } from "./runtime/group.ts";
import { openSession } from "./runtime/types.ts";
import { isolateLane } from "./live-repo.ts";
import { KEY_RE, reservedKey, type Lane } from "./store-types.ts";
import { DEFAULT_BUDGET_MIN } from "./watchdog-rules.ts";

/** The lane rules footer, cut off before a new one is written so a re-opened lane keeps exactly one copy. */
const FOOTER_MARK = "## Lane rules (added by dori";

export async function startLane(
  d: Deps,
  key: string,
  briefFile: string,
  opts: { cwd?: string; group?: string; budgetMin?: number } = {},
): Promise<Lane> {
  if (!KEY_RE.test(key)) throw new Refusal(`lane key must match ${KEY_RE}`);
  const reserved = reservedKey(key);
  if (reserved) throw new Refusal(reserved);
  const budgetMin = opts.budgetMin ?? DEFAULT_BUDGET_MIN;
  if (!(Number.isFinite(budgetMin) && budgetMin > 0))
    throw new Refusal("--budget-min must be a positive number of minutes");
  const existing = d.store.lane(key);
  if (existing && existing.status !== "done" && existing.status !== "lost")
    throw new Refusal(`lane ${key} is already open in ${refText(existing.sessionRef)}`);
  let cwd = resolve(opts.cwd ?? process.cwd());
  // Checked before anything is written or opened: a missing brief was a raw ENOENT, and a missing cwd went on to the runtime.
  if (!existsSync(briefFile)) throw new Refusal(`no brief file ${briefFile}`);
  if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw new Refusal(`no directory ${cwd}`);
  const briefPath = d.store.briefPath(key);
  const footer = prompt("lane-footer.md", { key, dori: d.doriCmd });
  // Re-opening a lane reuses its brief file: the old footer is cut off first, so the rules land in it once instead of
  // again on every open (14 copies of them, 2026-11-18).
  const body = readFileSync(briefFile, "utf8");
  const cut = body.indexOf(FOOTER_MARK);
  const isolated = await isolateLane(d, key, (cut < 0 ? body : body.slice(0, cut)).trimEnd(), cwd);
  cwd = isolated.cwd;
  await Bun.write(briefPath, `${isolated.text}\n\n${footer}`);

  // The group is the caller's own when it runs in a session of the selected runtime (a lane opened from the lead's
  // workspace stays there); otherwise herdr gets a new "dori" workspace and hc this home's group label.
  const rt = d.runtimes.default;
  const self = d.runtimes.selfAny(process.env);
  const group =
    opts.group ??
    (self?.runtime === rt.kind ? self.group : undefined) ??
    (rt.kind === "herdr" ? await rt.createGroup("dori", cwd) : groupId(d.store.root));
  const kickoff = `Read your brief at ${briefPath} and execute it. Your lane key is ${key}.`;
  const agent = d.laneModel === undefined ? d.agentCmd : `${d.agentCmd} --model ${d.laneModel}`;
  const ref = await openSession(
    rt,
    { name: key, role: "lane", container: "tab", cwd, env: { DORI_LANE: key, DORI_HOME: d.store.root }, group },
    `${agent} ${shq(kickoff)}`,
  );
  await rt.keepAsTab?.(ref, self);

  const now = d.now();
  const lane: Lane = {
    key,
    sessionRef: ref,
    paneId: ref.id,
    tabId: ref.container ?? "",
    brief: briefPath,
    cwd,
    budgetMin,
    status: "working",
    createdAt: now,
    lastActivityAt: now,
    nudges: 0,
    log: [{ at: now, kind: "start", text: briefFile }],
  };
  d.store.saveLane(lane);
  await tellLead(d, `[START ${key}] lane opened in ${refText(ref)}`, key);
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
  // A report after READY keeps the lane ready: its final answer stands, and the watchdog can still close it
  // (fix-self-20261201 sat 21h as "waiting" after one more report, holding a loop slot).
  if (status && lane.status !== "ready") lane.status = status;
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

export async function done(d: Deps, key: string, by = "lead"): Promise<void> {
  const lane = d.store.lane(key);
  if (!lane) throw new Refusal(`no lane ${key}`);
  if (lane.status !== "ready") throw new Refusal(`lane ${key} is ${lane.status}, not ready: no final answer recorded`);
  const rt = d.runtimes.for(lane.sessionRef);
  const { status: st } = await rt.probe(lane.sessionRef);
  if (st === "working") throw new PaneBusy(`lane ${key} pane is ${st}; let it finish first`);
  if (st === "blocked" || st === "error") throw new Refusal(`lane ${key} pane is ${st}; let it finish first`);
  if (st !== "gone") await rt.close(lane.sessionRef);
  lane.status = "done";
  lane.log.push({ at: d.now(), kind: "done", text: `closed by ${by}` });
  d.store.saveLane(lane);
  const chat = chatLanes(d.store.root);
  const open = d.store
    .lanes()
    .filter((l) => !chat.includes(l.key) && (l.status === "working" || l.status === "waiting" || l.status === "ready"));
  if (open.length === 0) void runHook(d, "onIdle", { key });
}

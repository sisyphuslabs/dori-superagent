import { existsSync, readFileSync } from "node:fs";
import { type Deps, prompt } from "./harness.ts";
import { loadHooks, substitute } from "./hooks.ts";
import { send } from "./inbox.ts";
import { type MemoryNote, notesForContext, readNudges, recordNudge } from "./memory-notes.ts";
import { runWithModelFallback } from "./model-dispatch.ts";
import { Refusal } from "./refusal.ts";
import { KEY_RE, type Lane } from "./store-types.ts";

export type WatchMatch = {
  readonly laneKey: string;
  readonly noteId: string;
  readonly nudge: string;
  readonly delivery: "DELIVERED" | "QUEUED" | "HELD" | "DRY_RUN";
};

export type WatchResult = {
  readonly checkedLanes: number;
  readonly evaluatedNotes: number;
  readonly nudges: readonly WatchMatch[];
  readonly skipped: readonly string[];
};

export type WatchOpts = {
  readonly laneKey?: string;
  readonly model?: string;
  readonly rulesOnly?: boolean;
  readonly dryRun?: boolean;
};

type ParsedNudge = { readonly noteId: string; readonly nudge: string };

const BRIEF_CAP = 2000;
const SCREEN_LINES = 40;
const LOG_TAIL = 8;
const RULES_NUDGE_CAP = 240;

const WORD_CHAR = /[\p{L}\p{N}]/u;
const TOKEN_RE = /[\p{L}\p{N}]+/gu;
const NUDGE_LINE = /^NUDGE\s+([a-z0-9][a-z0-9-]{1,60}):\s*(.+)$/;
const FENCE_OPEN = /^\s*(`{3,}|~{3,})/;
const FENCE_CLOSE = /^\s*(`{3,}|~{3,})\s*$/;

const STOPWORDS: ReadonlySet<string> = new Set(
  (
    "about after all also always and any are been before being between but can did does done dont during each " +
    "for from had has have here how into its just keep made make may might more most must never not only onto " +
    "other our over run running should some such than that the their them then there they this through under " +
    "use used using very was were what when where which who why will with within without you your"
  ).split(" "),
);

const firstLine = (s: string): string => s.trim().split("\n")[0] ?? "";
const collapseWs = (s: string): string => s.replace(/\s+/g, " ").trim();

function extractTokens(text: string): string[] {
  const out: string[] = [];
  for (const m of text.toLowerCase().matchAll(TOKEN_RE)) {
    const tok = m[0];
    if (tok.length >= 3 && !STOPWORDS.has(tok)) out.push(tok);
  }
  return out;
}

function hasExactTerm(haystack: string, term: string): boolean {
  if (!term) return false;
  for (let from = 0; ;) {
    const idx = haystack.indexOf(term, from);
    if (idx < 0) return false;
    const before = idx > 0 ? (haystack[idx - 1] ?? "") : "";
    const after = idx + term.length < haystack.length ? (haystack[idx + term.length] ?? "") : "";
    if (!WORD_CHAR.test(before) && !WORD_CHAR.test(after)) return true;
    from = idx + 1;
  }
}

export function prefilterNotes(
  notes: readonly MemoryNote[],
  contextText: string,
  lane: { readonly key: string; readonly cwd: string },
): MemoryNote[] {
  const ctxLower = contextText.toLowerCase();
  const ctxTokens = new Set<string>();
  for (const m of ctxLower.matchAll(TOKEN_RE)) ctxTokens.add(m[0]);
  const laneScope = `lane:${lane.key}`;
  return notes.filter((note) => {
    if (!note.active) return false;
    if (note.scope === laneScope) return true;
    if (note.scope !== "global" && !note.scope.startsWith("repo:")) return false;
    const tagHit = note.tags.some((raw) => {
      const tag = raw.trim().toLowerCase();
      if (!tag) return false;
      if (hasExactTerm(ctxLower, tag)) return true;
      const tokens = extractTokens(tag);
      return tokens.length > 0 && tokens.every((t) => ctxTokens.has(t));
    });
    if (tagHit) return true;
    const bodyTokens = new Set(extractTokens(note.body));
    if (bodyTokens.size === 0) return false;
    const needed = bodyTokens.size === 1 ? 1 : 2;
    let hits = 0;
    for (const tok of bodyTokens) if (ctxTokens.has(tok) && ++hits >= needed) return true;
    return false;
  });
}

export function parseWatcherOutput(stdout: string, allowedIds: ReadonlySet<string>): ParsedNudge[] {
  const out: ParsedNudge[] = [];
  const seen = new Set<string>();
  let fence: string | undefined;
  for (const raw of stdout.split(/\r?\n/)) {
    if (fence === undefined) {
      const open = FENCE_OPEN.exec(raw)?.[1];
      if (open) {
        fence = open;
        continue;
      }
    } else {
      const close = FENCE_CLOSE.exec(raw)?.[1];
      if (close && close[0] === fence[0] && close.length >= fence.length) fence = undefined;
      continue;
    }
    const match = NUDGE_LINE.exec(raw);
    if (!match) continue;
    const noteId = match[1]!;
    const nudge = match[2]!.trim();
    if (!nudge || !allowedIds.has(noteId) || seen.has(noteId)) continue;
    seen.add(noteId);
    out.push({ noteId, nudge });
  }
  return out;
}

function formatNotesBlock(notes: readonly MemoryNote[]): string {
  return notes
    .map((n) => {
      const tags = n.tags.length > 0 ? ` tags=[${n.tags.join(", ")}]` : "";
      return `- ${n.id} (scope=${n.scope}${tags}): ${collapseWs(n.body)}`;
    })
    .join("\n");
}

async function buildContext(d: Deps, lane: Lane): Promise<string> {
  const parts: string[] = [`Lane: ${lane.key}`, `Cwd: ${lane.cwd}`];
  if (lane.brief && existsSync(lane.brief)) {
    const brief = readFileSync(lane.brief, "utf8").trim().slice(0, BRIEF_CAP);
    if (brief) parts.push(`Brief:\n${brief}`);
  }
  const recent = lane.log.slice(-LOG_TAIL);
  if (recent.length > 0) parts.push(`Recent log:\n${recent.map((e) => `[${e.kind}] ${e.text}`).join("\n")}`);
  try {
    const screen = (await d.runtimes.for(lane.sessionRef).read(lane.sessionRef, SCREEN_LINES)).trim();
    if (screen) parts.push(`Screen tail:\n${screen}`);
  } catch {}
  return parts.join("\n\n");
}

function selectLanes(d: Deps, laneKey?: string): Lane[] {
  if (laneKey !== undefined) {
    if (!KEY_RE.test(laneKey)) throw new Refusal(`invalid lane key ${laneKey}`);
    const lane = d.store.lane(laneKey);
    if (!lane) throw new Refusal(`no lane ${laneKey}`);
    if ((lane.status !== "working" && lane.status !== "waiting") || lane.migration === true)
      throw new Refusal(`lane ${laneKey} is ${lane.migration ? "migrating" : lane.status}, not open`);
    return [lane];
  }
  return d.store.lanes().filter((l) => (l.status === "working" || l.status === "waiting") && l.migration !== true);
}

async function runWatcher(d: Deps, vars: { key: string; notes: string; context: string }, explicit?: string) {
  const hook = loadHooks(d.store.root).memoryWatcher;
  if (hook) {
    const [cmd, ...argv] = substitute(hook, vars);
    return d.exec(cmd ?? d.agentCmd, argv);
  }
  const text = prompt("memory-watch.md", vars);
  const run = await runWithModelFallback(d, { ...(explicit ? { explicit } : {}), profile: "fast" }, (p) =>
    d.exec(d.agentCmd, ["-p", "--no-session", "--tools", "", ...(p.model ? ["--model", p.model] : []), text]),
  );
  return run.result;
}

async function evaluateCandidates(
  d: Deps,
  lane: Lane,
  candidates: readonly MemoryNote[],
  context: string,
  opts?: WatchOpts,
): Promise<{ matches: ParsedNudge[] } | { skip: string }> {
  if (opts?.rulesOnly) {
    return { matches: candidates.map((n) => ({ noteId: n.id, nudge: collapseWs(n.body).slice(0, RULES_NUDGE_CAP) })) };
  }
  const notes = formatNotesBlock(candidates);
  const explicit = (opts?.model ?? process.env["DORI_WATCHER_MODEL"])?.trim() || undefined;
  const res = await runWatcher(d, { key: lane.key, notes, context }, explicit);
  if (res.code !== 0) {
    const why = res.stderr.trim() ? `: ${firstLine(res.stderr)}` : "";
    return { skip: `${lane.key}: watcher exited ${res.code}${why}` };
  }
  return { matches: parseWatcherOutput(res.stdout, new Set(candidates.map((n) => n.id))) };
}

export async function watchMemory(d: Deps, opts?: WatchOpts): Promise<WatchResult> {
  const lanes = selectLanes(d, opts?.laneKey);
  const nudges: WatchMatch[] = [];
  const skipped: string[] = [];
  let checkedLanes = 0;
  let evaluatedNotes = 0;
  for (const lane of lanes) {
    checkedLanes += 1;
    try {
      const seen = new Set(readNudges(d.store.root, lane.key).map((r) => r.noteId));
      const unseen = notesForContext(d.store.root, { key: lane.key, cwd: lane.cwd }).filter((n) => !seen.has(n.id));
      if (unseen.length === 0) continue;
      const context = await buildContext(d, lane);
      const candidates = prefilterNotes(unseen, context, { key: lane.key, cwd: lane.cwd });
      if (candidates.length === 0) continue;
      evaluatedNotes += candidates.length;
      const outcome = await evaluateCandidates(d, lane, candidates, context, opts);
      if ("skip" in outcome) {
        skipped.push(outcome.skip);
        continue;
      }
      for (const m of outcome.matches) {
        if (opts?.dryRun) {
          nudges.push({ laneKey: lane.key, noteId: m.noteId, nudge: m.nudge, delivery: "DRY_RUN" });
          continue;
        }
        const delivery = await send(d, lane.key, `[MEMORY-NUDGE ${m.noteId}] ${m.nudge}`, "memory-watch");
        recordNudge(d.store.root, lane.key, {
          noteId: m.noteId,
          at: d.now(),
          watermark: lane.lastActivityAt,
          message: m.nudge,
        });
        nudges.push({ laneKey: lane.key, noteId: m.noteId, nudge: m.nudge, delivery });
      }
    } catch (e) {
      skipped.push(`${lane.key}: ${firstLine(e instanceof Error ? e.message : String(e))}`);
    }
  }
  return { checkedLanes, evaluatedNotes, nudges, skipped };
}

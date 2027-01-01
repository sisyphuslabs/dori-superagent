import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { Refusal } from "./refusal.ts";

export type MemoryNote = {
  readonly id: string;
  readonly scope: string;
  readonly tags: readonly string[];
  readonly body: string;
  readonly active: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
};

export type NudgeRecord = {
  readonly noteId: string;
  readonly at: number;
  readonly watermark: number;
  readonly message: string;
};

const NOTE_ID_RE = /^[a-z0-9][a-z0-9-]{1,60}$/;
const LANE_KEY_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,60}$/;
let tmpSeq = 0;

const hasControlChar = (value: string): boolean => {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
};

const atomicWrite = (path: string, content: string): void => {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${tmpSeq++}.tmp`;
  writeFileSync(tmp, content, "utf8");
  renameSync(tmp, path);
};

const normalizePath = (p: string): string => (p.length > 1 ? p.replace(/\/+$/, "") : p);

const validateLaneKey = (laneKey: string): string => {
  if (!LANE_KEY_RE.test(laneKey)) {
    throw new Refusal(`invalid lane key ${JSON.stringify(laneKey)}: must match ${LANE_KEY_RE}`);
  }
  return laneKey;
};

const normalizeTags = (tags: readonly string[] | undefined): string[] => {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags ?? []) {
    const tag = raw.trim();
    if (!tag) continue;
    if (hasControlChar(tag) || tag.includes(",")) {
      throw new Refusal(`invalid note tag ${JSON.stringify(raw)}: must not contain commas or control characters`);
    }
    if (!seen.has(tag)) {
      seen.add(tag);
      out.push(tag);
    }
  }
  return out;
};

export function notesDir(root: string): string {
  return join(root, "notes");
}

export function validateNoteId(id: string): string {
  if (!NOTE_ID_RE.test(id)) {
    throw new Refusal(`invalid note id ${JSON.stringify(id)}: must match ${NOTE_ID_RE}`);
  }
  return id;
}

export function validateScope(scope: string): string {
  if (hasControlChar(scope)) {
    throw new Refusal(`invalid note scope ${JSON.stringify(scope)}: control characters are not allowed`);
  }
  if (scope === "global") return scope;
  if (scope.startsWith("repo:") || scope.startsWith("lane:")) {
    const target = scope.slice(5);
    if (target.length > 0 && target.trim() === target) return scope;
  }
  throw new Refusal(`invalid note scope ${JSON.stringify(scope)}: expected global, repo:<name>, or lane:<key>`);
}

export function formatNoteFile(note: MemoryNote): string {
  const id = validateNoteId(note.id);
  const scope = validateScope(note.scope);
  const tags = normalizeTags(note.tags);
  const body = note.body.replace(/\r\n/g, "\n");
  const header = [
    `id: ${id}`,
    `scope: ${scope}`,
    tags.length > 0 ? `tags: ${tags.join(", ")}` : "tags:",
    `active: ${note.active ? "true" : "false"}`,
    `createdAt: ${note.createdAt}`,
    `updatedAt: ${note.updatedAt}`,
  ].join("\n");
  return `${header}\n\n${body}\n`;
}

export function parseNoteFile(content: string): MemoryNote {
  const normalized = content.replace(/\r\n/g, "\n");
  const sep = normalized.indexOf("\n\n");
  if (sep < 0) throw new Refusal("invalid note file: missing blank line between header and body");
  const headerLines = normalized.slice(0, sep).split("\n");
  const rawBody = normalized.slice(sep + 2);
  const body = rawBody.endsWith("\n") ? rawBody.slice(0, -1) : rawBody;
  if (!body.trim()) throw new Refusal("invalid note file: body must not be empty");

  const headers = new Map<string, string>();
  for (const line of headerLines) {
    const colon = line.indexOf(":");
    if (colon <= 0) throw new Refusal(`invalid note header line: ${JSON.stringify(line)}`);
    headers.set(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
  }

  const id = validateNoteId(headers.get("id") ?? "");
  const scope = validateScope(headers.get("scope") ?? "");
  const tagsRaw = headers.get("tags");
  if (tagsRaw === undefined) throw new Refusal("invalid note file: missing tags header");
  const tags = tagsRaw
    ? tagsRaw
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean)
    : [];
  const activeRaw = headers.get("active");
  if (activeRaw !== "true" && activeRaw !== "false") {
    throw new Refusal(`invalid note active value: ${JSON.stringify(activeRaw ?? "")}`);
  }
  const createdAt = headers.get("createdAt") ?? "";
  const updatedAt = headers.get("updatedAt") ?? "";
  if (!createdAt || !updatedAt) throw new Refusal("invalid note file: missing createdAt or updatedAt");

  return { id, scope, tags, body, active: activeRaw === "true", createdAt, updatedAt };
}

export function addNote(
  root: string,
  input: { readonly id: string; readonly body: string; readonly scope?: string; readonly tags?: readonly string[] },
  now = Date.now(),
): MemoryNote {
  const id = validateNoteId(input.id);
  const scope = validateScope(input.scope ?? "global");
  const tags = normalizeTags(input.tags);
  const body = input.body.replace(/\r\n/g, "\n").trim();
  if (!body) throw new Refusal("note body must not be empty");

  const existing = getNote(root, id);
  const ts = new Date(now).toISOString();
  const note: MemoryNote = {
    id,
    scope,
    tags,
    body,
    active: true,
    createdAt: existing?.createdAt ?? ts,
    updatedAt: ts,
  };
  atomicWrite(join(notesDir(root), `${id}.md`), formatNoteFile(note));
  return note;
}

export function getNote(root: string, id: string): MemoryNote | undefined {
  if (!NOTE_ID_RE.test(id)) return undefined;
  const path = join(notesDir(root), `${id}.md`);
  if (!existsSync(path)) return undefined;
  return parseNoteFile(readFileSync(path, "utf8"));
}

export function listNotes(
  root: string,
  opts?: { readonly scope?: string; readonly includeRetired?: boolean },
): MemoryNote[] {
  if (opts?.scope !== undefined) validateScope(opts.scope);
  const dir = notesDir(root);
  if (!existsSync(dir)) return [];

  const notes: MemoryNote[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
    const id = entry.name.slice(0, -3);
    if (!NOTE_ID_RE.test(id)) continue;
    const note = parseNoteFile(readFileSync(join(dir, entry.name), "utf8"));
    if (!opts?.includeRetired && !note.active) continue;
    if (opts?.scope !== undefined && note.scope !== opts.scope) continue;
    notes.push(note);
  }
  return notes.sort((a, b) => a.id.localeCompare(b.id));
}

export function retireNote(root: string, id: string, now = Date.now()): MemoryNote {
  const validId = validateNoteId(id);
  const existing = getNote(root, validId);
  if (!existing) throw new Refusal(`no note ${validId}`);
  const retired: MemoryNote = {
    ...existing,
    active: false,
    updatedAt: new Date(now).toISOString(),
  };
  atomicWrite(join(notesDir(root), `${validId}.md`), formatNoteFile(retired));
  return retired;
}

export function notesForContext(root: string, ctx: { readonly key?: string; readonly cwd?: string }): MemoryNote[] {
  const cwd = ctx.cwd ? normalizePath(ctx.cwd) : undefined;
  const cwdBase = cwd ? basename(cwd) : undefined;
  return listNotes(root).filter((note) => {
    if (note.scope === "global") return true;
    if (note.scope.startsWith("lane:")) {
      return ctx.key !== undefined && ctx.key.length > 0 && note.scope.slice(5) === ctx.key;
    }
    if (note.scope.startsWith("repo:")) {
      if (!cwd) return false;
      const target = normalizePath(note.scope.slice(5));
      return cwd === target || cwdBase === target || cwd.endsWith(`/${target}`);
    }
    return false;
  });
}

export function readNudges(root: string, laneKey: string): NudgeRecord[] {
  const key = validateLaneKey(laneKey);
  const path = join(notesDir(root), "nudges", `${key}.json`);
  if (!existsSync(path)) return [];
  const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
  return Array.isArray(raw) ? (raw as NudgeRecord[]) : [];
}

export function recordNudge(root: string, laneKey: string, rec: NudgeRecord): void {
  const key = validateLaneKey(laneKey);
  validateNoteId(rec.noteId);
  const existing = readNudges(root, key);
  const path = join(notesDir(root), "nudges", `${key}.json`);
  atomicWrite(path, JSON.stringify([...existing, rec], null, 2) + "\n");
}

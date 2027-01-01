import { need, one, textOf, USAGE, type Args } from "./cli-args.ts";
import type { Deps } from "./harness.ts";
import { addNote, formatNoteFile, getNote, listNotes, retireNote, validateNoteId } from "./memory-notes.ts";
import { watchMemory, type WatchOpts } from "./memory-watch.ts";
import { Refusal } from "./refusal.ts";

const parseTags = (raw: readonly string[] | undefined): string[] =>
  (raw ?? [])
    .flatMap((part) => part.split(","))
    .map((tag) => tag.trim())
    .filter((tag) => tag.length > 0);

const formatListRow = (note: {
  readonly id: string;
  readonly active: boolean;
  readonly scope: string;
  readonly tags: readonly string[];
  readonly body: string;
}): string => {
  const state = note.active ? "active" : "retired";
  const tags = note.tags.length > 0 ? `[${note.tags.join(",")}] ` : "";
  const preview = note.body.replace(/\s+/g, " ").trim().slice(0, 80);
  return `${note.id.padEnd(24)} ${state.padEnd(8)} ${note.scope.padEnd(18)} ${tags}${preview}`;
};

export async function runNote(d: Deps, a: Args, sub: string | undefined): Promise<number> {
  const json = one(a, "json") === "true";
  switch (sub) {
    case "add": {
      const id = need(a.pos[2], "note id");
      const body = await textOf(a);
      const scope = one(a, "scope");
      const rawTags = a.flags.get("tags");
      const note = addNote(
        d.store.root,
        {
          id,
          body,
          ...(scope !== undefined ? { scope } : {}),
          ...(rawTags !== undefined ? { tags: parseTags(rawTags) } : {}),
        },
        d.now(),
      );
      console.log(json ? JSON.stringify(note) : `NOTE_ADDED ${note.id} scope=${note.scope}`);
      return 0;
    }
    case "list": {
      const scope = one(a, "scope");
      const includeRetired = one(a, "all") === "true";
      const notes = listNotes(d.store.root, {
        ...(scope !== undefined ? { scope } : {}),
        ...(includeRetired ? { includeRetired: true } : {}),
      });
      if (json) {
        console.log(JSON.stringify(notes));
      } else {
        for (const note of notes) console.log(formatListRow(note));
      }
      return 0;
    }
    case "show": {
      const id = validateNoteId(need(a.pos[2], "note id"));
      const note = getNote(d.store.root, id);
      if (note === undefined) throw new Refusal(`note not found: ${id}`);
      console.log(json ? JSON.stringify(note) : formatNoteFile(note).trimEnd());
      return 0;
    }
    case "retire": {
      const id = need(a.pos[2], "note id");
      const note = retireNote(d.store.root, id, d.now());
      console.log(json ? JSON.stringify(note) : `NOTE_RETIRED ${note.id}`);
      return 0;
    }
    case "watch": {
      const laneKey = one(a, "lane");
      const model = one(a, "model");
      const opts: WatchOpts = {
        ...(laneKey !== undefined ? { laneKey } : {}),
        ...(model ? { model } : {}),
        ...(one(a, "rules-only") === "true" ? { rulesOnly: true } : {}),
        ...(one(a, "dry-run") === "true" ? { dryRun: true } : {}),
      };
      const result = await watchMemory(d, opts);
      if (json) {
        console.log(JSON.stringify(result));
      } else {
        for (const m of result.nudges) console.log(`MEMORY_NUDGE ${m.laneKey} ${m.noteId} ${m.delivery}: ${m.nudge}`);
        console.log(
          `MEMORY_WATCH checked=${result.checkedLanes} nudges=${result.nudges.length} skipped=${result.skipped.length}`,
        );
      }
      return 0;
    }
    default: {
      const detail = sub === undefined ? "missing note subcommand" : `unknown note command ${sub}`;
      throw new Refusal(`${detail} (expected: add, list, show, retire, watch)\n\n${USAGE}`);
    }
  }
}

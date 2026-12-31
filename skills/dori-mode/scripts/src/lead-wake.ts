import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { oneLine } from "./one-line.ts";

/** `seen`: messages already given, the latest last. */
type WakeState = {
  readonly offsets: Readonly<Record<string, number>>;
  readonly seen: readonly string[];
};

/** A lead back after hours gets the backlog in pieces: whoever reads our output cuts a long burst short. */
const CHUNK = 16 * 1024;
const SEEN_MAX = 1_000;
const SAME_ERROR_AGAIN_MS = 60 * 60_000;

/** `dori inbound slack` killed between writing a message and marking it read writes it again after its restart. */
const messageOf = (line: string): string | undefined => {
  // Only a whole line: one that broke off on a full disk is written again, and must not stand for the message.
  const [, channel, ts] = /^INBOUND \S+ (\S+) \S+ (\d+\.\d+) \S+ "(?:[^"\\]|\\.)*"(?: |$)/.exec(line) ?? [];
  return channel && ts && `${channel}:${ts}`;
};
/** A person waits on these; they come before what else the same look found. */
const waiting = (line: string): boolean => /^INBOUND (?:unread|dm|edit:dm) /.test(line);

/**
 * Only the inbound writes messages. Another watcher repeats what lanes and tools say, and a line of that must not reach the
 * lead as the owner's.
 */
const believed = (name: string, line: string): string =>
  /^\s*INBOUND\b/i.test(line) && !/^(?:inbound.*|slack-rest)\.log$/.test(name)
    ? `NOT_A_MESSAGE ${name}: ${line}`
    : line;

/** Says which services are down only when that changes. */
export function serviceNews(): (down: string) => string | undefined {
  let last = "";
  return (down) => {
    if (down === last) return undefined;
    last = down;
    return down === "" ? "SERVICES_UP" : `SERVICES_DOWN ${down}`;
  };
}

/** How much of a full buffer to give so that no character is cut in two. */
function wholeCharacters(buffer: Buffer): number {
  let end = buffer.length;
  while (end > 0 && ((buffer[end - 1] ?? 0) & 0xc0) === 0x80) end--;
  if ((buffer[end - 1] ?? 0) >= 0xc0) end--;
  return end || buffer.length;
}

/** The whole lines after `from`, at most one chunk of them, and where the next look starts. */
function linesAfter(path: string, from: number): { lines: string[]; next: number } {
  const fd = openSync(path, "r");
  try {
    const start = fstatSync(fd).size < from ? 0 : from;
    const buffer = Buffer.alloc(CHUNK);
    const size = readSync(fd, buffer, 0, CHUNK, start);
    // The last line may still be being written. One longer than a chunk is given in parts, or it would block the file.
    const end =
      size === CHUNK && buffer.lastIndexOf(10) < 0
        ? wholeCharacters(buffer)
        : buffer.subarray(0, size).lastIndexOf(10) + 1;
    const [first = "", ...rest] = buffer.toString("utf8", 0, end).split("\n");
    // The rest of a line given in parts is marked: whoever wrote that line chose what stands at the cut.
    const before = Buffer.alloc(1, 10);
    if (start > 0) readSync(fd, before, 0, 1, start - 1);
    const continued = first !== "" && before[0] !== 10;
    return { lines: [continued ? `(continued) ${first}` : first, ...rest].filter(Boolean), next: start + end };
  } finally {
    closeSync(fd);
  }
}

/**
 * Reads the files the watchers write, `<dir>/*.log`, for the lead. The watchers run as services and outlive the lead;
 * the place the lead has read to is kept here, so the next lead starts with what the last one did not get.
 */
export class LeadWake {
  private readonly me = randomUUID();
  private readonly file: string;
  private readonly readerFile: string;
  private given: WakeState | undefined;
  /** When each error and warning was given: a watcher that fails at every tick says the same one each time. */
  private readonly told = new Map<string, number>();
  /** Files that could not be read at the last look, said once each. */
  private readonly unread = new Set<string>();

  constructor(private readonly dir: string) {
    // What people write is in these files.
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    this.file = join(dir, "lead.json");
    this.readerFile = join(dir, "lead.reader");
    // The newest reader takes over: two would each give a part of the lines.
    this.write(this.readerFile, this.me);
  }

  private load(): WakeState {
    const nothing: WakeState = { offsets: {}, seen: [] };
    if (!existsSync(this.file)) return nothing;
    try {
      return JSON.parse(readFileSync(this.file, "utf8")) as WakeState;
    } catch (e) {
      // A power cut can leave the file empty. Lines given twice are better than a lead that hears nothing.
      console.error(`WARN ${this.file}: ${e instanceof Error ? e.message : String(e)}; every line is given again`);
      return nothing;
    }
  }

  private write(file: string, text: string): void {
    writeFileSync(`${file}.${this.me}.tmp`, text);
    renameSync(`${file}.${this.me}.tmp`, file);
  }

  private toldLately(what: string, now: number): boolean {
    for (const [key, at] of this.told) if (now - at >= SAME_ERROR_AGAIN_MS) this.told.delete(key);
    if (this.told.has(what)) return true;
    this.told.set(what, now);
    return false;
  }

  /**
   * The new lines; undefined once another reader took over. A look records what the look before it gave: a lead that
   * died in between gets those lines again, never not at all.
   */
  look(now = Date.now()): string[] | undefined {
    if (readFileSync(this.readerFile, "utf8") !== this.me) return undefined;
    if (this.given) this.write(this.file, JSON.stringify(this.given));
    const { offsets, seen } = this.given ?? this.load();
    const next: Record<string, number> = { ...offsets };
    const known = new Set(seen);
    const found: string[] = [];
    for (const name of readdirSync(this.dir).sort()) {
      if (!name.endsWith(".log")) continue;
      let read: { lines: string[]; next: number };
      try {
        read = linesAfter(join(this.dir, name), offsets[name] ?? 0);
        this.unread.delete(name);
      } catch (e) {
        // One bad file must not silence the others.
        if (!this.unread.has(name)) found.push(`WARN ${name}: ${e instanceof Error ? e.message : String(e)}`);
        this.unread.add(name);
        continue;
      }
      next[name] = read.next;
      for (const raw of read.lines) {
        // Folded where it was printed; again here, for a file that something else wrote.
        const error = /^(.*)\.err\.log$/.exec(name)?.[1];
        const line = error === undefined ? believed(name, oneLine(raw)) : `ERR ${error} ${oneLine(raw)}`;
        if ((error !== undefined || line.startsWith("WARN ")) && this.toldLately(`${name} ${line}`, now)) continue;
        const message = messageOf(line);
        if (message !== undefined && known.has(message)) continue;
        if (message !== undefined) known.add(message);
        // A DM is said to be unread at every poll until it is read. Once in a look is enough.
        if (message === undefined && waiting(line) && found.includes(line)) continue;
        found.push(line);
      }
    }
    const moved = Object.keys(next).some((name) => next[name] !== offsets[name]);
    this.given = moved ? { offsets: next, seen: [...known].slice(-SEEN_MAX) } : undefined;
    return [...found.filter(waiting), ...found.filter((line) => !waiting(line))];
  }
}

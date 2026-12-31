import { closeSync, fstatSync, fsyncSync, openSync, readSync, writeSync } from "node:fs";

/**
 * Appends one whole record. A writer that stopped mid-record (a full disk, a kill, a power cut) left no newline: start on
 * a fresh line, so its cut-off line stays one bad line and this record stays whole.
 */
export function appendJsonl(path: string, record: unknown, opts: { mode: number; sync?: boolean }): void {
  const fd = openSync(path, "a+", opts.mode);
  try {
    const size = fstatSync(fd).size;
    const last = Buffer.alloc(1);
    const torn = size > 0 && readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 0x0a;
    const line = `${JSON.stringify(record)}\n`;
    let bytes = Buffer.from(torn ? `\n${line}` : line);
    // A disk that fills up takes part of a write and reports success; only the next write says ENOSPC. The whole record
    // is written again on its own line, since another writer may have appended after the part.
    for (let wrote = writeSync(fd, bytes); wrote < bytes.length; wrote = writeSync(fd, bytes))
      bytes = Buffer.from(wrote === bytes.length - 1 ? "\n" : `\n${line}`);
    if (opts.sync) fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

const noted = new Set<string>();

/**
 * For a line that does not parse: true when it begins like a record and has no end, so it is a write cut off halfway, or
 * when it is the zeros a power cut leaves. It is named on stderr once. Anything else is damage to report: a line that
 * has its end was acknowledged.
 */
export function skipTorn(path: string, index: number, line: string): boolean {
  if ((!line.startsWith('{"') && line !== "{" && !line.startsWith("\0")) || line.endsWith("}")) return false;
  const seen = `${path}\n${line}`;
  if (!noted.has(seen)) console.error(`skipped a record cut off mid-write: ${path}:${index + 1}`);
  noted.add(seen);
  return true;
}

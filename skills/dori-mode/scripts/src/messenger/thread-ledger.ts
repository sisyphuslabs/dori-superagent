import { mkdirSync, renameSync } from "node:fs";
import { dirname } from "node:path";

import { underLock } from "../heavy-lock.ts";

export const tsAfter = (a: string, b: string): boolean => Number(a) > Number(b);

export type LedgerThread = { readonly channel: string; readonly rootTs: string; readonly seenTs: string };

/** A write takes milliseconds. A file system that refuses flock, or a suspended holder, must not hang a sender. */
const LOCK_WAIT_MS = 5_000;

export class ThreadLedger {
  private threads = new Map<string, LedgerThread>();

  constructor(private readonly file: string) {}

  private key(channel: string, rootTs: string): string {
    return `${channel}:${rootTs}`;
  }

  /**
   * What the file holds now, merged in. Every `dori send` is its own process writing this same file, so a watch that
   * read it once never hears a thread opened after it started; whichever side read further through a thread keeps its
   * place.
   */
  private async load(): Promise<void> {
    let disk: LedgerThread[];
    try {
      disk = JSON.parse(await Bun.file(this.file).text()) as LedgerThread[];
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
      throw e;
    }
    for (const t of disk) {
      const k = this.key(t.channel, t.rootTs);
      const mine = this.threads.get(k);
      if (!mine || tsAfter(t.seenTs, mine.seenTs)) this.threads.set(k, t);
    }
  }

  /**
   * One writer at a time from the read to the rename, or a thread another process records in between is lost. When the
   * lock cannot be taken (no flock(2) here, a lock file this user may not open, a holder that does not let go) the change goes on without it: the
   * message is already posted, and an error here would make the sender post it again.
   */
  private async exclusively(change: () => Promise<void>): Promise<void> {
    const dir = dirname(this.file);
    mkdirSync(dir, { recursive: true });
    let locked = false;
    const section = async () => {
      locked = true;
      await this.load();
      await change();
    };
    try {
      await underLock(dir, section, undefined, LOCK_WAIT_MS);
    } catch (e) {
      if (locked) throw e;
      await section();
    }
  }

  private async save(): Promise<void> {
    const tmp = `${this.file}.${process.pid}.tmp`;
    await Bun.write(tmp, JSON.stringify([...this.threads.values()], null, 1));
    renameSync(tmp, this.file);
  }

  async record(channel: string, rootTs: string, postedTs: string): Promise<void> {
    await this.exclusively(async () => {
      const k = this.key(channel, rootTs);
      // Our own post is no proof that the replies before it were read: a followed thread keeps its place.
      if (this.threads.has(k)) return;
      this.threads.set(k, { channel, rootTs, seenTs: postedTs });
      await this.save();
    });
  }

  async markSeen(channel: string, rootTs: string, ts: string): Promise<void> {
    const further = (): LedgerThread | undefined => {
      const prev = this.threads.get(this.key(channel, rootTs));
      return prev && tsAfter(ts, prev.seenTs) ? { ...prev, seenTs: ts } : undefined;
    };
    await this.load();
    if (!further()) return;
    await this.exclusively(async () => {
      const next = further();
      if (!next) return;
      this.threads.set(this.key(channel, rootTs), next);
      await this.save();
    });
  }

  /** A thread Slack no longer has; asking for it would fail in every poll. */
  async forget(channel: string, rootTs: string): Promise<void> {
    await this.exclusively(async () => {
      if (this.threads.delete(this.key(channel, rootTs))) await this.save();
    });
  }

  async list(): Promise<LedgerThread[]> {
    await this.load();
    return [...this.threads.values()];
  }
}

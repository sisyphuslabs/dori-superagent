import { mkdirSync, renameSync } from "node:fs";
import { dirname } from "node:path";

import { underLock } from "../heavy-lock.ts";

export const tsAfter = (a: string, b: string): boolean => Number(a) > Number(b);

export type LedgerThread = {
  readonly channel: string;
  readonly rootTs: string;
  readonly seenTs: string;
  /** Only its place is kept, for the threads view: Dori has not written there, so nobody asks Slack for its replies. */
  readonly viewed?: true;
  /** Followed since our own post at `seenTs`, and not read yet: a reply from before that post may still be new. */
  readonly unread?: true;
};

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
      if (!mine || !tsAfter(mine.seenTs, t.seenTs)) this.threads.set(k, t);
      else if (mine.viewed && !t.viewed) this.threads.set(k, { ...t, seenTs: mine.seenTs });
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
      const kept = this.threads.get(k);
      if (kept && !kept.viewed) return;
      // In a thread that our post opened there is nothing before it.
      const fresh = postedTs === rootTs ? { seenTs: postedTs } : { seenTs: postedTs, unread: true as const };
      this.threads.set(k, { channel, rootTs, ...(kept ? { seenTs: kept.seenTs } : fresh) });
      await this.save();
    });
  }

  /**
   * The place of a thread moves only to a reply that was shown, never to a post of our own: a reply may have come just
   * before that post. With `keep`, a thread that is not followed gets a place too.
   */
  async showed(channel: string, rootTs: string, ts: string, keep = false): Promise<void> {
    const moved = (): LedgerThread | undefined => {
      const kept = this.threads.get(this.key(channel, rootTs));
      if (!kept) return keep ? { channel, rootTs, seenTs: ts, viewed: true } : undefined;
      if (!kept.unread && !tsAfter(ts, kept.seenTs)) return undefined;
      return { channel, rootTs, seenTs: ts, ...(kept.viewed ? { viewed: true } : {}) };
    };
    await this.load();
    if (!moved()) return;
    await this.exclusively(async () => {
      const next = moved();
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

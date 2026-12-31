import { handedPosts, saveShown, shownPosts } from "./handover.ts";
import type { Inbound } from "./messenger/slack-inbound.ts";

const postId = (i: Inbound): string => `${i.channel}:${i.ts}`;

/** The posts this machine printed while it held the right, and those the machine before it had printed. */
export class PrintedPosts {
  private epoch: number | undefined;
  private handed: ReadonlyMap<string, number> = new Map();
  private shown = new Map<string, number>();
  constructor(
    private readonly stateDir: string,
    private readonly warn: (message: string) => void,
  ) {}

  /** To be called before each read. Another machine may have read on since the right was here last. Tells whether it moved. */
  load(epoch: number): boolean {
    if (epoch === this.epoch) return false;
    this.handed = handedPosts(this.stateDir);
    this.shown = new Map(shownPosts(this.stateDir));
    this.epoch = epoch;
    return true;
  }

  /** Without what another machine printed. What this one printed comes again after a restart, as without the right. */
  fresh(items: readonly Inbound[]): readonly Inbound[] {
    return items.filter((i) => !i.ts || !this.handed.has(postId(i)));
  }

  add(items: readonly Inbound[], now = Date.now()): void {
    const posts = items.filter((i) => i.ts);
    if (!posts.length) return;
    for (const i of posts) this.shown.set(postId(i), now);
    try {
      saveShown(this.stateDir, this.shown, now);
    } catch (e) {
      // They are out already: the places of their threads must still move, or every poll prints them again.
      this.warn(`cannot store which posts were printed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

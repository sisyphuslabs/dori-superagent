import { closeSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { replaceDurably } from "./durable-file.ts";
import { defaultFlock, type Flock } from "./heavy-lock.ts";
import { CHANGED, type Handover, threadPlaces } from "./handover.ts";
import { AnswerRightError } from "./messenger/http.ts";
import type { Clock } from "./run.ts";

/** What this machine knows about who may answer. `to` is the machine the right was last given to. */
type State = {
  readonly holder: string | null;
  readonly epoch: number;
  readonly to?: string;
  /** Reading has stopped for a hand-over until this time; after it, reading goes on by itself. */
  readonly closingUntil?: number;
  /** A person was told to look at the lead: the last poll before that stop is over, so nothing new reaches it. */
  readonly quiet?: true;
};

/** Says whether the lead has answered everything it read; "a person looks" when nothing here can tell. */
export type Settled = (() => Promise<boolean>) | "a person looks";

const POLL_MS = 50;
/** Nobody holds a lock alone for longer than a few file writes, so a longer wait means that the lock does not work here. */
const SHORT_WAIT = 200;
const LOCK_SH = 1,
  LOCK_EX = 2,
  LOCK_NB = 4;

/**
 * Two machines that run the same Dori must never both answer. One of them holds the right to write; the other only
 * waits. The right moves by hand: it leaves one machine before the other gets it, so a hand-over cut off anywhere
 * leaves nobody answering, never two. Nothing expires into a second holder: a machine that lost only its network is
 * still running.
 */
export class AnswerRight {
  constructor(
    private readonly stateDir: string,
    readonly machine: string,
    private readonly clock: Clock,
    private readonly flock: Flock = defaultFlock(),
  ) {}

  /** An unreadable file refuses the write that asked. */
  state(): State {
    let text: string;
    try {
      text = readFileSync(join(this.stateDir, "answer-right.json"), "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return { holder: null, epoch: 0 };
      throw this.unusable(e);
    }
    try {
      return JSON.parse(text) as State;
    } catch (e) {
      throw this.unusable(e);
    }
  }

  private unusable(e: unknown): AnswerRightError {
    const why = e instanceof Error ? e.message : String(e);
    return new AnswerRightError(
      `NO_ANSWER_RIGHT nothing was sent: the answer right in ${this.stateDir} is unusable: ${why}`,
    );
  }

  holds(): boolean {
    return this.state().holder === this.machine;
  }

  /**
   * The only way the record changes: `next` sees what is there now, and throws when that is not what it expects. A
   * command that waited must not write back what was true before.
   */
  private async update(next: (now: State) => State): Promise<State> {
    const change = () => {
      const state = next(this.state());
      replaceDurably(join(this.stateDir, "answer-right.json"), state);
      return state;
    };
    return this.locked("state", LOCK_EX, change, SHORT_WAIT);
  }

  /**
   * Reads and writes share their lock; a hand-over takes it alone. The kernel drops it with its process, so a killed
   * holder never keeps it.
   */
  private async locked<T>(what: string, mode: number, section: () => T | Promise<T>, tries = Infinity): Promise<T> {
    let fd: number;
    try {
      mkdirSync(this.stateDir, { recursive: true });
      fd = openSync(join(this.stateDir, `answer-right.${what}.lock`), "a");
    } catch (e) {
      throw this.unusable(e);
    }
    try {
      for (let left = tries; this.flock(fd, mode | LOCK_NB) !== 0; left--) {
        if (left <= 1)
          throw new AnswerRightError(`the ${what} lock of the answer right in ${this.stateDir} is not free`);
        await this.clock.sleep(POLL_MS);
      }
      return await section();
    } finally {
      closeSync(fd);
    }
  }

  private require(): void {
    const { holder, to } = this.state();
    if (holder === this.machine) return;
    const where = to ? `it went to ${to}` : "it was never given here";
    throw new AnswerRightError(
      `NO_ANSWER_RIGHT nothing was sent: this machine (${this.machine}) may not answer; ${where}`,
    );
  }

  /** Runs one write to the messenger, or refuses it. A hand-over waits until every write that got in here is over. */
  async write<T>(send: () => Promise<T>): Promise<T> {
    const guarded = () => {
      this.require();
      return send();
    };
    return this.locked("write", LOCK_SH, guarded, SHORT_WAIT);
  }

  /** Runs one poll of the inbox. In the other two states nothing is read or marked. */
  async read(poll: () => Promise<void>): Promise<"read" | "waiting" | "handing over"> {
    const guarded = async () => {
      const { holder, closingUntil = 0 } = this.state();
      if (holder !== this.machine) return "waiting";
      if (this.clock.now() < closingUntil) return "handing over";
      await poll();
      return "read";
    };
    return this.locked("read", LOCK_SH, guarded, SHORT_WAIT);
  }

  /**
   * Gives the right away. Reading stops first, then the lead finishes what it has read (`settled`), then writing stops,
   * and only then is there something to hand over. Called again after a cut-off, it goes on where it was. `settled`
   * takes its own time between two looks. When a person looks, the first call only stops the reading, and the second
   * one, while that lasts, is their word: a look before the last poll was over could miss what it printed.
   */
  async give(to: string, settled: Settled, waitMs: number): Promise<Handover> {
    if (to === this.machine) throw new AnswerRightError("the right cannot be given to this same machine");
    return this.locked("give", LOCK_EX, () => this.giveAlone(to, settled, waitMs), 1);
  }

  private async giveAlone(to: string, settled: Settled, waitMs: number): Promise<Handover> {
    const now = this.state();
    if (now.holder === null && now.to === undefined) throw new AnswerRightError("this machine never held the right");
    if (now.holder === null && now.to !== to)
      throw new AnswerRightError(`the right already went to ${now.to}; only that machine can give it on`);
    if (now.holder !== null && now.holder !== this.machine)
      throw new AnswerRightError("this machine does not hold the right");
    threadPlaces(this.stateDir); // unreadable places are found while this machine still answers
    if (now.holder === this.machine) await this.stopAnswering(now, to, settled, waitMs);
    // Every post under way is over once this lock is free. In those minutes `take --alone` may have run here.
    return this.locked("write", LOCK_EX, () => {
      const now = this.state();
      if (now.holder !== null || now.to !== to) throw new AnswerRightError(CHANGED);
      return { to, epoch: now.epoch, threads: threadPlaces(this.stateDir) };
    });
  }

  private async stopAnswering(from: State, to: string, settled: Settled, waitMs: number): Promise<void> {
    let mine = from;
    const change = async (next: State) => {
      mine = await this.update((now) => {
        if (JSON.stringify(now) !== JSON.stringify(mine)) throw new AnswerRightError(CHANGED);
        return next;
      });
    };
    const held = { holder: this.machine, epoch: from.epoch };
    const pause = (quiet: { quiet?: true }) =>
      change({ ...held, closingUntil: this.clock.now() + waitMs + 60_000, ...quiet });
    await pause({});
    // Asked only now that the new pause is written: no poll can have started in between.
    const wasQuiet = from.quiet === true && this.clock.now() < (from.closingUntil ?? 0);
    await this.locked("read", LOCK_EX, () => {}); // the poll that was running has printed what it read
    await pause(settled === "a person looks" ? { quiet: true } : {}); // that may have taken minutes, and the lead gets its whole time
    if (settled === "a person looks" && !wasQuiet)
      throw new AnswerRightError(
        `NOT_YET reading has stopped for ${Math.round(waitMs / 1000) + 60} seconds: look at the lead, and run the same command again once it has answered everything it read`,
      );
    const deadline = this.clock.now() + waitMs;
    const look = async (): Promise<boolean> => {
      try {
        return settled === "a person looks" || (await settled());
      } catch (e) {
        await change(held);
        const why = e instanceof Error ? e.message : String(e);
        throw new AnswerRightError(`cannot see the lead (${why}); nothing changed, this machine still answers`);
      }
    };
    while (!(await look())) {
      if (this.clock.now() < deadline) continue;
      await change(held);
      throw new AnswerRightError(
        "the lead did not finish what it has read in time; nothing changed, this machine still answers",
      );
    }
    // Past this time reading has gone on by itself, and there may be a message that nobody has answered.
    if (this.clock.now() >= (mine.closingUntil ?? 0))
      throw new AnswerRightError("this machine slept through the hand-over; nothing changed, it still answers");
    await change({ holder: null, epoch: this.later(from.epoch), to });
  }

  /** Takes a right that was given to this machine, and reads on from where the other one stopped. */
  async take({ to, epoch, threads }: Handover): Promise<void> {
    if (to !== this.machine)
      throw new AnswerRightError(`this hand-over is for ${to}, not for this machine (${this.machine})`);
    await this.update((mine) => {
      if (mine.holder === this.machine && mine.epoch === epoch) return mine;
      // The giver's own record, when its state folder was copied here after `give`: it names this machine, which no
      // record that was written here does.
      const copied = mine.holder === null && mine.to === this.machine && mine.epoch === epoch;
      if (mine.epoch >= epoch && !copied)
        throw new AnswerRightError("this hand-over is an old one: the right has moved since");
      // The threads first: a machine that may answer but reads from an old place would answer twice.
      replaceDurably(join(this.stateDir, "slack-threads.json"), threads);
      return { holder: this.machine, epoch };
    });
  }

  /** Moves are numbered by the time: machines that did not see each other's moves still agree on which came last. */
  private later(epoch: number): number {
    return Math.max(epoch + 1, this.clock.now());
  }

  /**
   * The first right of all, or the one of a machine that is gone. The caller has seen that no other machine answers.
   * Returns the machine the right was given to before: the file from here still works there, until `drop` runs on it.
   */
  async takeAlone(): Promise<string | undefined> {
    let given: string | undefined;
    await this.update(({ epoch, to }) => {
      given = to;
      return { holder: this.machine, epoch: this.later(epoch) };
    });
    return given;
  }

  /** Stops answering here, with nobody to answer instead: for a machine that comes back after its right was taken. */
  async drop(): Promise<void> {
    await this.update(({ epoch }) => ({ holder: null, epoch: this.later(epoch) }));
    await this.locked("write", LOCK_EX, () => {});
  }
}

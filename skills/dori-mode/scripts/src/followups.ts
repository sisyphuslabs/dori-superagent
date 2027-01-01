import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { pidAlive } from "./heavy-slot.ts";
import { digest } from "./memory-evidence.ts";
import type { Clock } from "./run.ts";
import { Worklog, WorklogError, type WorklogItem } from "./worklog.ts";

type Row = {
  readonly id: string;
  readonly owner: string;
  readonly origin: string;
  readonly binding: string;
  readonly deadline: number;
  readonly pid: number;
  readonly pulse: number;
  readonly state: "waiting" | "sending" | "sent" | "cancelled" | "reviewed";
  readonly receipt: string | null;
};

const path = (root: string) => join(root, "followups", "timers.sqlite");
const originOf = (item: WorklogItem) => digest([item.id, item.source, item.openedAt, item.title]);
const beat = 5000;
const live = (row: Row, now: number) => row.pulse <= now && now - row.pulse < beat * 3 && pidAlive(row.pid);
function status(row: Row, now: number) {
  switch (row.state) {
    case "waiting":
      if (!live(row, now)) return "lost";
      return now >= row.deadline ? "overdue" : "armed";
    case "sending":
      return live(row, now) ? "sending" : "uncertain";
    case "sent":
    case "cancelled":
    case "reviewed":
      return row.state;
  }
}

// Boot and the lead's checks are read-only, including on a home that has never used a timer.
export function followups(root: string, clock: Clock, id?: string) {
  const file = path(root);
  if (!statSync(file, { throwIfNoEntry: false })) return [];
  using db = new Database(file, { readonly: true, strict: true });
  db.run("PRAGMA busy_timeout=3000");
  const rows = id
    ? db.query<Row, [string]>("SELECT * FROM timers WHERE id=?").all(id)
    : db.query<Row, []>("SELECT * FROM timers WHERE state IN ('waiting','sending') ORDER BY deadline").all();
  const active = new Set<string>();
  if (rows.some((row) => row.state === "waiting")) {
    const log = new Worklog(root).read();
    if (!log.problems.length) for (const item of log.items) if (!item.closedAt) active.add(originOf(item));
  }
  return rows.map((row) => ({
    id: row.id,
    source: "timer",
    pid: row.pid,
    state: row.state === "waiting" && !active.has(row.origin) ? "invalid" : status(row, clock.now()),
    due: new Date(row.deadline).toISOString(),
    receipt: row.receipt,
  }));
}

export function wakeProblems(root: string, clock: Clock) {
  return followups(root, clock)
    .filter((row) => row.state !== "armed" && row.state !== "sending")
    .map((row) => "LANE_FOLLOWUP " + row.id + " " + row.state);
}

export class Followup {
  private readonly db: Database;
  private readonly log: Worklog;

  constructor(
    root: string,
    private readonly id: string,
    private readonly clock: Clock,
  ) {
    this.log = new Worklog(root);
    mkdirSync(join(root, "followups"), { recursive: true, mode: 0o700 });
    this.db = new Database(path(root), { create: true, strict: true });
    this.db.run("PRAGMA busy_timeout=3000");
    this.db.run(`CREATE TABLE IF NOT EXISTS timers (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, origin TEXT NOT NULL, binding TEXT NOT NULL, deadline INTEGER NOT NULL,
      pid INTEGER NOT NULL, pulse INTEGER NOT NULL, state TEXT NOT NULL, receipt TEXT)`);
  }

  [Symbol.dispose]() {
    this.db.close();
  }

  private read() {
    return this.db.query<Row, [string]>("SELECT * FROM timers WHERE id=?").get(this.id);
  }

  private check(source: string) {
    const log = this.log.read();
    const item = log.items.find((item) => item.id === this.id);
    if (log.problems.length || !item || item.closedAt || item.source !== source)
      throw new WorklogError("followup needs an open worklog item in this exact destination");
    return originOf(item);
  }

  resolve() {
    const row = this.read();
    const log = this.log.read();
    const closed = log.items.find((item) => item.id === this.id && item.closedAt);
    if (
      !row ||
      row.state !== "sending" ||
      pidAlive(row.pid) ||
      log.problems.length ||
      !closed ||
      originOf(closed) !== row.origin
    )
      throw new WorklogError("resolve needs an exited sender and the original item closed with a result");
    if (!this.db.run("UPDATE timers SET state='reviewed' WHERE id=? AND state='sending'", [this.id]).changes)
      throw new WorklogError("followup already resolved");
  }

  cancel() {
    if (!this.db.run("UPDATE timers SET state='cancelled' WHERE id=? AND state='waiting'", [this.id]).changes)
      throw new WorklogError("no waiting timer to cancel");
  }

  // The foreground monitor owns the text and the authenticated post. Nothing on disk is a send instruction.
  async wait(source: string, text: string, seconds: number, ready: (due: string) => void) {
    const owner = randomUUID();
    const origin = this.check(source);
    const binding = digest([text, seconds]);
    const deadline = this.db
      .transaction(() => {
        const now = this.clock.now();
        const row = this.read();
        if (row) {
          if (row.origin !== origin || row.binding !== binding || status(row, now) !== "lost" || row.deadline <= now)
            throw new WorklogError("followup already registered; check followup list before acting");
          this.db.run("UPDATE timers SET owner=?,pid=?,pulse=? WHERE id=?", [owner, process.pid, now, this.id]);
          return row.deadline;
        }
        const due = now + seconds * 1000;
        this.db.run("INSERT INTO timers VALUES(?,?,?,?,?,?,?,'waiting',NULL)", [
          this.id,
          owner,
          origin,
          binding,
          due,
          process.pid,
          now,
        ]);
        return due;
      })
      .immediate();
    ready(new Date(deadline).toISOString());
    for (;;) {
      const left = deadline - this.clock.now();
      if (left <= 0) return owner;
      await this.clock.sleep(Math.min(beat, left));
      const tick = this.db.run("UPDATE timers SET pulse=? WHERE id=? AND owner=? AND state='waiting'", [
        this.clock.now(),
        this.id,
        owner,
      ]);
      if (!tick.changes) return null;
    }
  }

  async post(source: string, owner: string | undefined, post: () => Promise<string | number>) {
    const origin = this.check(source);
    // Completion and timeout compete for one irreversible claim. A crash after this write needs reconciliation.
    const claimed = this.db.run(
      "UPDATE timers SET state='sending',pid=?,pulse=? WHERE id=? AND origin=? AND state='waiting' AND (? IS NULL OR owner=?)",
      [process.pid, this.clock.now(), this.id, origin, owner ?? null, owner ?? null],
    );
    if (!claimed.changes) {
      if (owner) {
        const row = this.read();
        if (row?.owner !== owner || row.state !== "waiting") return null;
      }
      throw new WorklogError("no waiting followup; check delivery before acting");
    }
    try {
      const receipt = String(await post());
      const valid = source.startsWith("slack:") ? /^\d+\.\d+$/ : /^[1-9]\d*$/;
      if (!valid.test(receipt)) throw new WorklogError("invalid receipt");
      this.db.run("UPDATE timers SET state='sent',receipt=? WHERE id=?", [receipt, this.id]);
      return receipt;
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      throw new WorklogError("followup delivery uncertain; check the original thread, do not resend");
    }
  }
}

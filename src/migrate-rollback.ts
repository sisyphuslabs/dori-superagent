import type { Deps } from "./harness.ts";
import type { MigrateOpts, Subject } from "./migrate-capture.ts";
import { moveBack } from "./migrate-inbox.ts";
import { closeForRollback } from "./migrate-swap.ts";
import { Refusal } from "./refusal.ts";
import { refText } from "./refs.ts";
import { lockMigration, type MigrateJournal, readJournal, removeJournal, writeJournal } from "./store-journal.ts";

/** A rollback journal means cleanup is still owed even after the source lane closed. */
export const hasRollback = (d: Deps, key: string): boolean => readJournal(d.store.root, key)?.phase === "rollback";

export const rollbackLaneKeys = (d: Deps): string[] =>
  d.store
    .lanes()
    .filter((l) => hasRollback(d, l.key))
    .map((l) => l.key);

/** Finish an interrupted rollback: close the replacement and remove the journal only once it is confirmed gone. */
export async function cleanupRollback(
  d: Deps,
  name: string,
  j: MigrateJournal | undefined,
  opts: MigrateOpts,
  subject: (opts: MigrateOpts) => Subject,
): Promise<number | undefined> {
  if (j?.phase !== "rollback") return undefined;
  if (opts.dryRun) {
    opts.log(`PLAN ${name} ${refText(j.from)} -> ${opts.to} (resume at rollback)`);
    return 0;
  }
  if (j.newRef === undefined) throw new Refusal(`rollback journal of ${name} has no replacement`);
  const release = lockMigration(d.store.root, name, d.now());
  if (!release) throw new Refusal(`another dori migrate of ${name} is running`);
  try {
    const s = subject(opts);
    const source = await d.runtimes
      .for(j.from)
      .probe(j.from)
      .catch(() => undefined);
    if (source === undefined) {
      opts.log(`MIGRATE_INCOMPLETE ${name} ${refText(j.from)}: source health is unknown; journal kept`);
      return 3;
    }
    if (source.status === "gone") {
      await moveBack(d, j.from, j.newRef, opts);
      s.switchTo(j.from);
      if (!(await closeForRollback(d, j.newRef))) {
        opts.log(`MIGRATE_ROLLBACK ${name} ${refText(j.newRef)} cleanup failed; retry again`);
        return 3;
      }
      writeJournal(d.store.root, {
        name: j.name,
        kind: j.kind,
        phase: "hold",
        from: j.from,
        to: j.to,
        at: j.at,
        ...(j.briefPath === undefined ? {} : { briefPath: j.briefPath }),
        ...(j.cwd === undefined ? {} : { cwd: j.cwd }),
        ...(j.space === undefined ? {} : { space: j.space }),
        ...(j.requireModel === undefined ? {} : { requireModel: j.requireModel }),
      });
      opts.log(`MIGRATE_INCOMPLETE ${name} ${refText(j.newRef)} cleaned up; source gone, reset to hold`);
      return 3;
    }
    await moveBack(d, j.from, j.newRef, opts);
    s.switchTo(j.from);
    writeJournal(d.store.root, { ...j, restored: true });
    if (!(await closeForRollback(d, j.newRef))) {
      opts.log(`MIGRATE_ROLLBACK ${name} ${refText(j.newRef)} cleanup failed; retry again`);
      return 3;
    }
    s.setHold(false);
    removeJournal(d.store.root, name);
    opts.log(`MIGRATE_ROLLBACK ${name} ${refText(j.newRef)} cleaned up`);
    return 3;
  } finally {
    release();
  }
}

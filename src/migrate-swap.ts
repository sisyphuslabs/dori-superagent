import type { Deps } from "./harness.ts";
import type { MigrateOpts, Subject } from "./migrate-capture.ts";
import { drainForward, moveBack, moveInbox } from "./migrate-inbox.ts";
import { loopReplacementWhy, replacementWhy } from "./migrate-replacement.ts";
import { verify } from "./migrate-verify.ts";
import { refText } from "./refs.ts";
import { groupId } from "./runtime/group.ts";
import { formatRef, openSession, type RuntimeKind, type SessionRef, type SessionRuntime } from "./runtime/types.ts";
import { type MigrateJournal, removeJournal, writeJournal } from "./store-journal.ts";
import type { Role } from "./store-types.ts";

export const runtimeOf = (d: Deps, kind: RuntimeKind): SessionRuntime => d.runtimes.for({ runtime: kind, id: "" });

/** The group new sessions join on the target: this home's group label on hc, a new "dori" workspace on herdr. */
const targetGroup = async (d: Deps, rt: SessionRuntime, cwd: string): Promise<string> =>
  rt.kind === "hc" ? groupId(d.store.root) : rt.createGroup("dori", cwd);

/** Step (4): opens the replacement on the target; the journal records it as soon as it exists, before its start. */
async function open(d: Deps, s: Subject, j: MigrateJournal, command: string): Promise<MigrateJournal> {
  const rt = runtimeOf(d, j.to);
  const spec = s.spec(await targetGroup(d, rt, s.cwd));
  let opened = j;
  const newRef = await openSession(rt, spec, command, (ref) => {
    opened = { ...j, phase: "opened", newRef: ref };
    writeJournal(d.store.root, opened);
  });
  const next: MigrateJournal = { ...opened, phase: "opened", newRef };
  writeJournal(d.store.root, next);
  return next;
}

/** Attempt the close and report whether the runtime now confirms the session is gone; a failed close is retried. */
export async function closeForRollback(d: Deps, ref: SessionRef): Promise<boolean> {
  const rt = d.runtimes.for(ref);
  if ((await rt.probe(ref).catch(() => undefined))?.status === "gone") return true;
  try {
    await rt.close(ref);
  } catch {
    // the probe below decides whether it is gone anyway
  }
  return (await rt.probe(ref).catch(() => undefined))?.status === "gone";
}

/**
 * Steps (4)-(8) for an agent session, resuming at the journal's phase: open, verify (rollback on failure: close the
 * new one, put the inbox back, clear the hold, exit 3), move the inbox, switch the record, close the old one.
 */
export async function swapAgent(d: Deps, s: Subject, j: MigrateJournal, command: string, opts: MigrateOpts) {
  if (j.phase === "hold") j = await open(d, s, j, command);
  const newRef = j.newRef as SessionRef;
  if (j.phase === "opened") {
    const cur = s.current();
    if (cur !== undefined && cur.runtime === newRef.runtime && cur.id === newRef.id) {
      j = { ...j, phase: "switched" };
      writeJournal(d.store.root, j);
    }
  }
  if (j.phase === "opened") {
    const v = await verify(d, newRef, opts);
    if (!v.ok) {
      if (v.unknown) {
        writeJournal(d.store.root, j);
        opts.log(`MIGRATE_INCOMPLETE ${s.name} ${formatRef(newRef)} ${v.why}; journal kept`);
        return 3;
      }
      j = { ...j, phase: "rollback", restored: false };
      writeJournal(d.store.root, j);
      await moveBack(d, j.from, newRef, opts);
      j = { ...j, restored: true };
      writeJournal(d.store.root, j);
      if (!(await closeForRollback(d, newRef))) {
        writeJournal(d.store.root, j);
        s.setHold(false);
        opts.log(
          `MIGRATE_ROLLBACK ${s.name} ${formatRef(newRef)} ${v.why}; replacement not confirmed gone, retry dori migrate to finish`,
        );
        return 3;
      }
      s.setHold(false);
      removeJournal(d.store.root, s.name);
      opts.log(`MIGRATE_ROLLBACK ${s.name} ${formatRef(newRef)} ${v.why}`);
      return 3;
    }
    await moveInbox(d, j.from, newRef, opts);
    s.switchTo(newRef);
    j = { ...j, phase: "switched" };
    writeJournal(d.store.root, j);
  }
  const check = await replacementWhy(d, newRef, j.requireModel ?? opts.requireModel);
  if (!check.ok) {
    if (check.unknown) {
      writeJournal(d.store.root, j);
      opts.log(`MIGRATE_INCOMPLETE ${s.name} ${formatRef(j.from)} -> ${formatRef(newRef)} ${check.why}; journal kept`);
      return 3;
    }
    const source = await d.runtimes
      .for(j.from)
      .probe(j.from)
      .catch(() => undefined);
    if (source === undefined || source.status === "gone") {
      writeJournal(d.store.root, j);
      opts.log(
        `MIGRATE_INCOMPLETE ${s.name} ${formatRef(j.from)} -> ${formatRef(newRef)} ${check.why}; source is gone too, journal kept`,
      );
      return 3;
    }
    j = { ...j, phase: "rollback", restored: false };
    writeJournal(d.store.root, j);
    await moveBack(d, j.from, newRef, opts);
    s.switchTo(j.from);
    j = { ...j, restored: true };
    writeJournal(d.store.root, j);
    if (!(await closeForRollback(d, newRef))) {
      writeJournal(d.store.root, j);
      s.setHold(false);
      opts.log(
        `MIGRATE_ROLLBACK ${s.name} ${formatRef(newRef)} ${check.why}; replacement not confirmed gone, retry dori migrate to finish`,
      );
      return 3;
    }
    s.setHold(false);
    removeJournal(d.store.root, s.name);
    opts.log(`MIGRATE_ROLLBACK ${s.name} ${formatRef(newRef)} ${check.why}; ${refText(j.from)} restored`);
    return 3;
  }
  if (!(await closeForRollback(d, j.from))) {
    writeJournal(d.store.root, j);
    opts.log(
      `MIGRATE_INCOMPLETE ${s.name} ${formatRef(j.from)} -> ${formatRef(newRef)}: old session not confirmed gone; retry dori migrate to finish`,
    );
    return 3;
  }
  await drainForward(d, j.from, newRef, opts);
  removeJournal(d.store.root, s.name);
  s.setHold(false);
  opts.log(`MIGRATED ${s.name} ${refText(j.from)} -> ${formatRef(newRef)}`);
  return 0;
}

/**
 * A loop session is a plain process with no state. duty-loop: the old loop is closed FIRST (the duty lock allows one
 * loop per home anyway), then the new one opens; hourly-loop: the new one opens, then the old one closes (its own lock
 * serialises the two). Resumes at the journal's phase; there is no inbox and no agent to verify.
 */
export async function swapLoop(d: Deps, role: Role, j: MigrateJournal, cwd: string, opts: MigrateOpts) {
  const closeFirst = role === "duty-loop";
  const command = role === "duty-loop" ? `${d.doriCmd} duty --interval 60` : `${d.doriCmd} loop`;
  if (j.phase === "hold") {
    if (closeFirst && !(await closeForRollback(d, j.from))) {
      opts.log(
        `MIGRATE_INCOMPLETE ${role} ${formatRef(j.from)}: old loop not confirmed gone; retry dori migrate to finish`,
      );
      return 3;
    }
    const rt = runtimeOf(d, j.to);
    const group = await targetGroup(d, rt, cwd);
    const spec = {
      name: role,
      role,
      container: "tab",
      cwd,
      env: { DORI_HOME: d.store.root },
      group,
      ...(opts.space === undefined ? {} : { space: opts.space }),
    } as const;
    const newRef = await openSession(rt, spec, command, (ref) => {
      writeJournal(d.store.root, { ...j, phase: "opened", newRef: ref, started: false });
    });
    j = { ...j, phase: "opened", newRef, started: true };
    writeJournal(d.store.root, j);
  }
  const newRef = j.newRef as SessionRef;
  if (j.phase === "opened" && j.started !== true) {
    if (!(await closeForRollback(d, newRef))) {
      writeJournal(d.store.root, j);
      opts.log(`MIGRATE_INCOMPLETE ${role} ${formatRef(newRef)}: start did not complete; retry dori migrate`);
      return 3;
    }
    const reset: MigrateJournal = {
      name: j.name,
      kind: j.kind,
      phase: "hold",
      from: j.from,
      to: j.to,
      at: j.at,
      ...(j.cwd === undefined ? {} : { cwd: j.cwd }),
      ...(j.space === undefined ? {} : { space: j.space }),
    };
    writeJournal(d.store.root, reset);
    opts.log(`MIGRATE_INCOMPLETE ${role}: replacement did not start; retry dori migrate`);
    return 3;
  }
  const check = await loopReplacementWhy(d, newRef, role, opts);
  if (!check.ok) {
    if (check.unknown) {
      writeJournal(d.store.root, j);
      opts.log(`MIGRATE_INCOMPLETE ${role} ${formatRef(j.from)} -> ${formatRef(newRef)} ${check.why}; journal kept`);
      return 3;
    }
    const source = await d.runtimes
      .for(j.from)
      .probe(j.from)
      .catch(() => undefined);
    const sourceLive = source !== undefined && source.status !== "gone";
    j = { ...j, phase: "rollback", restored: false };
    writeJournal(d.store.root, j);
    if (sourceLive) {
      d.store.setRole(role, j.from);
      j = { ...j, restored: true };
      writeJournal(d.store.root, j);
    }
    if (!(await closeForRollback(d, newRef))) {
      writeJournal(d.store.root, j);
      opts.log(
        `MIGRATE_ROLLBACK ${role} ${formatRef(newRef)} ${check.why}; replacement not confirmed gone, retry dori migrate to finish`,
      );
      return 3;
    }
    if (!sourceLive) {
      writeJournal(d.store.root, j);
      opts.log(
        `MIGRATE_INCOMPLETE ${role} ${formatRef(j.from)} -> ${formatRef(newRef)} ${check.why}; source is gone too, journal kept`,
      );
      return 3;
    }
    removeJournal(d.store.root, role);
    opts.log(`MIGRATE_ROLLBACK ${role} ${formatRef(newRef)} ${check.why}; ${refText(j.from)} restored`);
    return 3;
  }
  if (j.phase === "opened") {
    d.store.setRole(role, newRef);
    j = { ...j, phase: "switched" };
    writeJournal(d.store.root, j);
  }
  if (!(await closeForRollback(d, j.from))) {
    writeJournal(d.store.root, j);
    opts.log(
      `MIGRATE_INCOMPLETE ${role} ${formatRef(j.from)} -> ${formatRef(newRef)}: old loop not confirmed gone; retry dori migrate to finish`,
    );
    return 3;
  }
  removeJournal(d.store.root, role);
  opts.log(`MIGRATED ${role} ${refText(j.from)} -> ${formatRef(newRef)}`);
  return 0;
}

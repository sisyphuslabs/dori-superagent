import { readdirSync, readFileSync } from "node:fs";

import type { Exec } from "../exec.ts";
import type { ForegroundProcess } from "../types.ts";

/** The same columns on macOS and Linux (procps); `-ww` keeps each command line whole. */
const PS_ARGV: readonly string[] = ["-A", "-ww", "-o", "pid=,pgid=,tpgid=,tty=,args="];
/** One row: pid, process group, the foreground group of its terminal, the terminal, then the command line. */
const ROW = /^\s*(\d+)\s+(\d+)\s+(-?\d+)\s+(\S+)\s+(.*)$/;

type Row = {
  readonly pid: number;
  readonly pgid: number;
  readonly tpgid: number;
  readonly tty: string;
  readonly args: string;
};
type ForegroundGroup = { readonly pgid: number; readonly processes: readonly ForegroundProcess[] };

const psRows = async (exec: Exec): Promise<readonly Row[]> => {
  const ran = await exec("ps", PS_ARGV).catch(() => undefined);
  if (ran?.code !== 0) return [];
  return ran.stdout.split("\n").flatMap((line) => {
    const [, pid, pgid, tpgid, tty = "", args = ""] = ROW.exec(line) ?? [];
    return pid === undefined ? [] : [{ pid: Number(pid), pgid: Number(pgid), tpgid: Number(tpgid), tty, args }];
  });
};

/** The file's text; undefined when it is not there, as when its process has just ended. */
const proc = (path: string): string | undefined => {
  try {
    return readFileSync(`/proc/${path}`, "utf8");
  } catch {
    return undefined;
  }
};

/** One process as `ps` prints it: the argv joined with spaces, or the name in brackets when it has none. */
const procRow = (pid: number): Row | undefined => {
  const stat = proc(`${pid}/stat`);
  if (stat === undefined) return undefined;
  // The name can hold anything, `) ` too. After it: state, ppid, pgrp, session, tty_nr, tpgid.
  const nameEnd = stat.lastIndexOf(") ");
  const [, , pgid, , tty = "0", tpgid] = stat.slice(nameEnd + 2).split(" ");
  const args = proc(`${pid}/cmdline`)?.replaceAll("\0", " ").trim();
  return {
    pid,
    pgid: Number(pgid),
    tpgid: Number(tpgid),
    tty: tty === "0" ? "?" : tty,
    args: args || `[${stat.slice(stat.indexOf("(") + 1, nameEnd)}]`,
  };
};

const childrenOf = (pid: number): number[] => {
  let threads: string[];
  try {
    threads = readdirSync(`/proc/${pid}/task`);
  } catch {
    return [];
  }
  return threads
    .flatMap((thread) => (proc(`${pid}/task/${thread}/children`) ?? "").split(" "))
    .filter(Boolean)
    .map(Number);
};

/**
 * The rows of one terminal on Linux: the root, the leader of the foreground group, and what descends from them. Every
 * `ps` there reads all processes of the machine, even when asked for one, so a look at each lane would cost the
 * square of the lanes. Undefined where `/proc` does not show the root or its `children`: `ps` is asked then.
 */
const procRows = (rootPid: number): readonly Row[] | undefined => {
  const root = procRow(rootPid);
  if (root === undefined || proc(`${rootPid}/task/${rootPid}/children`) === undefined) return undefined;
  const pids = new Set([rootPid, root.tpgid]);
  for (const pid of pids) for (const child of childrenOf(pid)) pids.add(child);
  return [...pids].flatMap((pid) => procRow(pid) ?? []);
};

/**
 * The process group in front of the terminal whose root process is `rootPid`, from the OS process table: the root's
 * terminal and its foreground group id (TPGID), then every process of that group on that terminal.
 * An argv is joined with spaces, so an argument holding a space reads as several. Undefined when nothing is provable:
 * ps failed, the root is not listed or has no terminal, or no process is in that group.
 */
export async function foregroundGroup(exec: Exec, rootPid: number): Promise<ForegroundGroup | undefined> {
  const rows = (process.platform === "linux" ? procRows(rootPid) : undefined) ?? (await psRows(exec));
  const root = rows.find((r) => r.pid === rootPid);
  if (root === undefined || root.tpgid <= 0 || root.tty.startsWith("?")) return undefined;
  const processes = rows
    .filter((r) => r.pgid === root.tpgid && r.tty === root.tty)
    .map((r) => {
      const argv = r.args.split(/\s+/).filter(Boolean);
      return { name: argv[0] ?? "", argv, pid: r.pid };
    });
  return processes.length === 0 ? undefined : { pgid: root.tpgid, processes };
}

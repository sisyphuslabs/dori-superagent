// Jobs run by an outside launcher (hooks.startCommand and hooks.statusCommand). The rule: the loop starts a job at most
// once by itself. The start is recorded before the command runs, and any answer that is not a clear "not running" keeps it.
import { log } from "./backlog.ts";
import type { Deps } from "./harness.ts";
import { type ArgvTemplate, ConfigError, loadHooks, substitute } from "./hooks.ts";
import type { Item, LoopRun } from "./store-types.ts";

/** How long the loop waits for either command; one that takes longer is killed and counts as no answer. */
export const OUTSIDE_TIMEOUT_MS = 60_000;

/** `running`: every job the status command reports as running, whoever started it. No `start`: new items open lanes. */
export type Outside = { readonly start?: ArgvTemplate; readonly running: ReadonlySet<string> };

const reason = (e: unknown): string => (e instanceof Error ? e.message : String(e)).trim().split("\n")[0] ?? "";

async function ask(d: Deps, [cmd = "", ...argv]: readonly string[]): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let kill = (): void => {};
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      kill();
      reject(new Error(`no answer within ${OUTSIDE_TIMEOUT_MS / 1000} s`));
    }, OUTSIDE_TIMEOUT_MS);
  });
  try {
    const onSpawn = (proc: { kill(): void }): void => {
      kill = () => proc.kill();
    };
    const res = await Promise.race([d.exec(cmd, argv, { onSpawn }), late]);
    if (res.code !== 0) throw new Error(res.stderr.trim() || `exit ${res.code}`);
    return res.stdout;
  } finally {
    clearTimeout(timer);
  }
}

function parseJobs(stdout: string): { running: Set<string>; done: Set<string> } {
  const answer: unknown = JSON.parse(stdout);
  const keys = (name: "running" | "done"): Set<string> => {
    const list: unknown = typeof answer === "object" && answer !== null ? Reflect.get(answer, name) : undefined;
    if (!Array.isArray(list) || !list.every((key): key is string => typeof key === "string"))
      throw new Error(`hooks.statusCommand must print {"running": [keys], "done": [keys]}`);
    return new Set(list);
  };
  return { running: keys("running"), done: keys("done") };
}

/** Asks the launcher once and brings the backlog in line with its answer. Undefined = unknown, so nothing may start. */
export async function syncOutside(d: Deps, run: LoopRun): Promise<Outside | undefined> {
  const started = (): Item[] => d.store.items().filter((i) => i.status === "running" && i.outside);
  try {
    const { startCommand: start, statusCommand } = loadHooks(d.store.root);
    if (!statusCommand) {
      if (start) throw new ConfigError("hooks.startCommand needs hooks.statusCommand");
      if (started().length === 0) return { running: new Set() };
      throw new ConfigError("hooks.statusCommand is gone while outside jobs may run; restore it or drop them");
    }
    const { running, done } = parseJobs(await ask(d, statusCommand));
    const move = (item: Item, status: Item["status"], kind: "start" | "done" | "reopen", why: string): void => {
      item.status = status;
      log(d, item, kind, why);
      run.synced.push(`${item.id} ${status} (${why})`);
    };
    for (const item of d.store.items()) {
      if (item.status === "open" && running.has(item.id)) {
        item.outside = true;
        move(item, "running", "start", "already running outside");
      } else if (item.status === "running" && item.outside && !running.has(item.id)) {
        delete item.outside;
        if (done.has(item.id)) {
          move(item, "done", "done", "outside job done");
          continue;
        }
        item.decision = "the outside launcher does not know this job; make sure it is not running, then retry or drop?";
        delete item.askedAt;
        delete item.remindedAt;
        move(item, "open", "reopen", "outside job neither running nor done");
      }
    }
    return { ...(start ? { start } : {}), running };
  } catch (e) {
    const jobs = started().map((i) => i.id);
    run.findings.push(
      `outside jobs unknown, nothing starts: ${reason(e)}${jobs.length ? ` (maybe running: ${jobs.join(", ")})` : ""}`,
    );
    return undefined;
  }
}

/** Never throws for the launcher: a failed or lost answer leaves the item running until the status command settles it. */
export async function startOutside(d: Deps, run: LoopRun, item: Item, start: ArgvTemplate): Promise<void> {
  item.status = "running";
  item.outside = true;
  log(d, item, "start", "handed to hooks.startCommand");
  try {
    await ask(d, substitute(start, { key: item.id, brief: item.brief, cwd: item.cwd }));
  } catch (e) {
    run.findings.push(`${item.id} may be running: hooks.startCommand gave no clear answer (${reason(e)})`);
  }
}

import type { Exec } from "../../../../src/runtime/exec.ts";
import { HcRuntime } from "../../../../src/runtime/hc/index.ts";
import { HerdrRuntime } from "../../../../src/runtime/herdr/index.ts";
import { OmoHostRuntime } from "../../../../src/runtime/omo-host/index.ts";
import { Runtimes } from "../../../../src/runtime/registry.ts";
import { type RuntimeChoice, readRuntimeChoice } from "../../../../src/runtime/select.ts";
import type { RuntimeKind, SessionRuntime } from "../../../../src/runtime/types.ts";
import { configPath, type DoriConfig } from "./config.ts";

export type Ran = { readonly code: number; readonly out: string; readonly err: string };
export type RunOptions = {
  readonly cwd?: string;
  readonly timeoutMs?: number;
  readonly preserveOutput?: boolean;
  /**
   * With `timeoutMs`: run the command in its own process group and kill the whole group when the budget is spent, so a
   * forked grandchild (a shell's `curl`) can neither hold the pipes open past the budget nor outlive it. Opt-in: the
   * group no longer receives the caller's Ctrl+C, so only a short, bounded send should ask for it.
   */
  readonly killGroup?: boolean;
};
export type Runner = (argv: readonly string[], opts?: RunOptions) => Promise<Ran>;

export const run: Runner = async (argv, opts = {}) => {
  if (opts.killGroup && opts.timeoutMs) return runGroup(argv, opts, opts.timeoutMs);
  let p: ReturnType<typeof Bun.spawn>;
  try {
    p = Bun.spawn([...argv], {
      stdout: "pipe",
      stderr: "pipe",
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
      ...(opts.timeoutMs ? { timeout: opts.timeoutMs, killSignal: "SIGKILL" } : {}),
    });
  } catch (e) {
    return { code: 127, out: "", err: e instanceof Error ? e.message : String(e) };
  }
  const [out, err, code] = await Promise.all([
    new Response(p.stdout as ReadableStream).text(),
    new Response(p.stderr as ReadableStream).text(),
    p.exited,
  ]);
  return {
    code: p.signalCode ? 124 : code,
    out: opts.preserveOutput ? out : out.trim(),
    err: (p.signalCode ? `killed by ${p.signalCode} (timeout)` : err).trim(),
  };
};

/** How long pipes may keep draining after the group kill before the runner returns with what it already has. */
const KILL_GRACE_MS = 200;

/** Reads a pipe chunk by chunk, so what arrived is readable even if the pipe never ends. */
const collect = (stream: ReadableStream<Uint8Array>) => {
  const chunks: Uint8Array[] = [];
  const done = (async () => {
    try {
      for await (const c of stream) chunks.push(c);
    } catch {
      // a pipe torn down by the kill ends the read; what arrived so far is kept
    }
  })();
  return { done, text: () => Buffer.concat(chunks).toString("utf8") };
};

const killTree = (p: ReturnType<typeof Bun.spawn>): void => {
  try {
    process.kill(-p.pid, "SIGKILL");
  } catch {
    p.kill("SIGKILL");
  }
};

/**
 * `killGroup`: the budget bounds the command and everything it forked. A child killed by the budget comes back as 124
 * with the output and stderr that arrived; a child that exited on its own keeps its own code even if a grandchild held
 * the pipes until the budget ran out (that grandchild is killed with the group, and the runner says so in `err`).
 */
const runGroup = async (argv: readonly string[], opts: RunOptions, budget: number): Promise<Ran> => {
  let p: ReturnType<typeof Bun.spawn>;
  try {
    p = Bun.spawn([...argv], {
      stdout: "pipe",
      stderr: "pipe",
      detached: true,
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
    });
  } catch (e) {
    return { code: 127, out: "", err: e instanceof Error ? e.message : String(e) };
  }
  const out = collect(p.stdout as ReadableStream<Uint8Array>);
  const err = collect(p.stderr as ReadableStream<Uint8Array>);
  let exitedFirst = false;
  let fired = false;
  let onKill = (): void => undefined;
  const killed = new Promise<void>((resolve) => {
    onKill = resolve;
  });
  const timer = setTimeout(() => {
    fired = true;
    killTree(p);
    onKill();
  }, budget);
  const code = await p.exited.then((c) => {
    exitedFirst = !p.signalCode;
    return c;
  });
  await Promise.race([Promise.all([out.done, err.done]), killed.then(() => Bun.sleep(KILL_GRACE_MS))]);
  clearTimeout(timer);
  const shape = (text: string): string => (opts.preserveOutput ? text : text.trim());
  const stderr = err.text().trim();
  if (!exitedFirst) {
    const why = `killed by ${p.signalCode ?? "SIGKILL"}${fired ? " (timeout)" : ""}`;
    return { code: 124, out: shape(out.text()), err: stderr ? `${why}\n${stderr}` : why };
  }
  const note = fired ? "a forked process held the output open past the budget and was killed" : "";
  return { code, out: shape(out.text()), err: [stderr, note].filter(Boolean).join("\n") };
};

export type Clock = { readonly now: () => number; readonly sleep: (ms: number) => Promise<void> };
export const realClock: Clock = { now: () => Date.now(), sleep: (ms) => Bun.sleep(ms) };

export const iso = (clock: Clock): string => new Date(clock.now()).toISOString();

type Env = Readonly<Record<string, string | undefined>>;

/**
 * The runtimes of one process plus the choice that picked the default kind (printed by `dori boot`). A choice that
 * failed (no runtime detected, a bad DORI_RUNTIME) is thrown only where a new session would open, `default`: stored
 * lanes (`for`) and the caller's own session (`selfAny`) still resolve.
 */
export class ChosenRuntimes extends Runtimes {
  readonly choice: RuntimeChoice | undefined;
  readonly failure: Error | undefined;

  constructor(
    pick: () => RuntimeChoice,
    make: (kind: RuntimeKind) => SessionRuntime,
    private readonly placement: {
      readonly lane?: RuntimeKind | undefined;
      readonly lead?: RuntimeKind | undefined;
    } = {},
  ) {
    let choice: RuntimeChoice | undefined;
    let failure: Error | undefined;
    try {
      choice = pick();
    } catch (e) {
      failure = e instanceof Error ? e : new Error(String(e));
    }
    // Without a choice the selected kind is never read: `default` throws the failure first.
    super(choice?.kind ?? "hc", make);
    this.choice = choice;
    this.failure = failure;
  }

  override get default(): SessionRuntime {
    if (this.failure) throw this.failure;
    return super.default;
  }

  /** Where new lanes open: the config's `laneRuntime`, else the selected (default) runtime. */
  get lane(): SessionRuntime {
    return this.placement.lane === undefined ? this.default : this.for({ runtime: this.placement.lane, id: "" });
  }

  /** Where the lead session lives: the config's `leadRuntime`, else the selected (default) runtime. */
  get lead(): SessionRuntime {
    return this.placement.lead === undefined ? this.default : this.for({ runtime: this.placement.lead, id: "" });
  }
}

/** `DORI_RUNTIME` > the config's `runtime` > the root's detection (inside hc, inside herdr, hc on PATH, else herdr). */
export const runtimeChoice = (config: Pick<DoriConfig, "runtime">, env: Env): RuntimeChoice => {
  const fromEnv = env["DORI_RUNTIME"];
  if (!fromEnv && config.runtime !== undefined) return { kind: config.runtime, source: "config" };
  return readRuntimeChoice({ env, configPath: configPath() });
};

/** Every runtime behind the skill's Runner, so tests swap the binaries for a recorder; sleeps go through the clock. */
export const runtimesFor = (
  config: Pick<DoriConfig, "runtime" | "laneRuntime" | "leadRuntime">,
  env: Env,
  runner: Runner = run,
  clock: Clock = realClock,
): ChosenRuntimes => {
  const exec: Exec = async (cmd, argv) => {
    const r = await runner([cmd, ...argv]);
    return { code: r.code, stdout: r.out, stderr: r.err };
  };
  const make: Record<RuntimeKind, () => SessionRuntime> = {
    herdr: () => new HerdrRuntime(exec, env["DORI_HERDR_SESSION"], { env, sleep: clock.sleep }),
    hc: () => new HcRuntime(exec, { env, sleep: clock.sleep }),
    "omo-host": () => new OmoHostRuntime(exec, { env }),
  };
  return new ChosenRuntimes(
    () => runtimeChoice(config, env),
    (kind) => make[kind](),
    { lane: config.laneRuntime, lead: config.leadRuntime },
  );
};

const built = new WeakMap<object, ChosenRuntimes>();

/** The deps' own runtimes when injected, else one registry per deps object over its Runner and clock. */
export const runtimesOf = (deps: {
  readonly run: Runner;
  readonly clock: Clock;
  readonly config: Pick<DoriConfig, "runtime" | "laneRuntime" | "leadRuntime">;
  readonly rts?: ChosenRuntimes;
  readonly env?: Env;
}): ChosenRuntimes => {
  if (deps.rts) return deps.rts;
  let rts = built.get(deps);
  if (!rts) {
    rts = runtimesFor(deps.config, deps.env ?? process.env, deps.run, deps.clock);
    built.set(deps, rts);
  }
  return rts;
};

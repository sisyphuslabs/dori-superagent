/**
 * dori eval [--only A,B]: run the live scenarios now and print one line each (exit 1 on any fail).
 * dori deploy [--force] [--no-eval]: take the deploy branch into the live checkout only if the scenarios pass, else put
 * the previous commit back (deploy-gate.ts). The restarted services come from `liveEval.restart` in the config.
 */
import { existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { sendCmd } from "./browser-bridge.ts";
import { type Command, die } from "./cli-context.ts";
import type { DoriConfig } from "./config.ts";
import { deploy } from "./deploy-gate.ts";
import { dorichatBot } from "./dorichat-bot.ts";
import { type EvalDeps, evalLine, evalSettings, runEval, waitFor } from "./live-eval.ts";
import { DEPLOY_SCENARIOS, SCENARIOS, SHARES_SAFARI } from "./live-eval-scenarios.ts";
import { installIn, MAC_SERVE, macStalePath, macWorking, restartAll } from "./deploy-restart.ts";
import { cfgOf } from "./fixer-places.ts";
import { enqueue, isStopped, macDir, newId } from "./mac-jobs.ts";
import { run } from "./run.ts";
import { takeLock } from "../../../../src/inbox-lock.ts";
import { readSecretPath } from "../../../../src/vault.ts";

type DeployConfig = {
  /** Default: the fixer's `live`/`remote`/`branch` (`fixer-places.ts`), so both name the same checkout. */
  readonly liveRepo?: string;
  readonly deployBranch?: string;
  readonly liveEval?: { readonly remote?: string; readonly restart?: readonly string[]; readonly settleMs?: number };
};

/** Long-running services that load the live code once at start, so they must be restarted to run the new code. */
const RESTART = [
  "com.dori.superagent-discord",
  "com.dori.superagent-bridge",
  "com.dori.dorichat",
  "com.dori.browser-bridge",
  "com.dori.duty",
  "com.dori.watchdog",
  "com.dori.er",
  "com.dori.doritalk-mac",
];

/** The 맥손 job's reply hook: it is handed `… [--photo F] "<text>"`, and the last argument (the answer) lands in `out`. */
export const replyInto = (out: string): string[] => ["/bin/bash", "-c", 'printf "%s" "${@: -1}" > "$0"', out];

const stateIn = (config: DoriConfig) => {
  const dir = join(config.stateDir, "eval");
  mkdirSync(dir, { recursive: true });
  return {
    read: (name: string) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : undefined),
    // The kept Discord webhook is a credential: owner-only, like the other tokens.
    write: (name: string, v: string) => writeFileSync(join(dir, name), v, { mode: 0o600 }),
  };
};

const realDeps = (config: DoriConfig): EvalDeps => {
  const state = stateIn(config);
  const deps: EvalDeps = {
    fetch: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(30_000) }),
    now: () => Date.now(),
    random: () => Math.random(),
    sleep: (ms) => Bun.sleep(ms),
    secret: async (name) => {
      if (name.startsWith("env:")) return process.env[name.slice(4)] || undefined;
      // A token file is read the way its service reads it: keychain dori-<name> first (dori vault), then the file.
      if (!name.startsWith("keychain:")) return readSecretPath(name);
      const r = await run(["security", "find-generic-password", "-s", name.slice(9), "-w"], { timeoutMs: 10_000 });
      return r.code === 0 && r.out ? r.out : undefined;
    },
    browser: (op, args) => sendCmd(config, { op: op as never, args }),
    macJob: async (goal, budgetMs) => {
      const id = newId();
      const dir = join(config.stateDir, "eval");
      // Answers that came too late for an earlier check are leftovers: clear those whose run (the pid in the name) is gone.
      for (const f of readdirSync(dir).filter((n) => /^mac-\d+-.*\.txt$/.test(n))) {
        try {
          process.kill(Number(f.split("-")[1]), 0);
        } catch {
          rmSync(join(dir, f), { force: true });
        }
      }
      const out = join(dir, `mac-${process.pid}-${id}.txt`);
      // The answer comes back through the job's own reply hook: the last argument it is handed is the answer text.
      enqueue(config, { id, goal, send: false, reply: replyInto(out) });
      const text = await waitFor(deps, budgetMs, 5_000, async () =>
        existsSync(out) ? readFileSync(out, "utf8") : undefined,
      );
      rmSync(out, { force: true });
      return text;
    },
    serviceUp: async (label) => {
      const p = await run(["launchctl", "print", `gui/${process.getuid?.() ?? 501}/${label}`], { timeoutMs: 10_000 });
      return p.code === 0 && /state = running/.test(p.out);
    },
    forgetBotBudget: (channel, author) => {
      const path = join(config.stateDir, "discord-bot-replies.json");
      try {
        const counts = JSON.parse(readFileSync(path, "utf8")) as Record<string, Record<string, number>>;
        if (counts[channel]?.[author] === undefined) return;
        delete counts[channel][author];
        // Whole-file swap, so the Discord process never reads half a file.
        writeFileSync(`${path}.eval`, JSON.stringify(counts, null, 1));
        renameSync(`${path}.eval`, path);
      } catch {
        // no budget file yet: nothing to clear
      }
    },
    macBlocked: async () => {
      if (isStopped(config)) return "멈춤 스위치가 켜져 있어요(dori-skill mac resume)";
      if (macWorking(config)) return "맥손이 다른 일을 하는 중이에요";
      if (existsSync(macStalePath(config))) return "맥손 탭을 새 코드로 다시 띄우지 못해 옛 코드예요";
      const queued = readdirSync(macDir(config, "queue")).filter((f) => f.endsWith(".json")).length;
      if (queued) return `맥손 줄에 다른 일이 ${queued}개 있어요`;
      const serving = await run(["pgrep", "-f", MAC_SERVE], { timeoutMs: 10_000 });
      return serving.code === 0 ? undefined : "맥손 탭(mac serve)이 안 떠 있어요";
    },
    state,
  };
  return deps;
};

/** The owner hears every outcome in 도리방, and the lead in its inbox: it started the deploy and acts on a refusal. */
const tell = async (config: DoriConfig, text: string): Promise<void> => {
  const bot = dorichatBot(config);
  console.log(text);
  if (bot?.cfg.chatId) await bot.tg.send({ chatId: bot.cfg.chatId }, `[회귀 시험] ${text}`).catch(() => undefined);
  const harness = (config as { incidents?: { harness?: readonly string[] } }).incidents?.harness;
  if (harness?.length && !/^\[배포\] (받을 새 코드가 없어요|.*반영, 시험 통과)/.test(text))
    await run([...harness, "send", "lead", "--text", text.slice(0, 1500)], { timeoutMs: 30_000 }).catch(
      () => undefined,
    );
};

const pick = (only: string | undefined) => {
  if (!only) return SCENARIOS;
  const names = only
    .split(",")
    .map((n) => n.trim())
    .filter(Boolean);
  if (!names.length) die("--only needs scenario names");
  const bad = names.filter((n) => !Object.hasOwn(SCENARIOS, n));
  if (bad.length) die(`unknown scenario ${bad.join(", ")} (have: ${Object.keys(SCENARIOS).join(", ")})`);
  return Object.fromEntries(names.map((n) => [n, SCENARIOS[n] as (typeof SCENARIOS)[string]]));
};

const evalCmd: Command = async ({ opt, values, config }) => {
  for (const flag of ["force", "background", "no-eval"])
    if (values[flag] !== undefined) die(`--${flag} belongs to deploy, not eval`);
  const results = await runEval(realDeps(config), evalSettings(config), pick(opt("only")), SHARES_SAFARI);
  for (const r of results) console.log(evalLine(r));
  // Same rule as the deploy gate: a fail, or nothing that passed, is not a green check.
  if (!results.some((r) => r.status === "pass")) console.log("통과한 시험이 하나도 없어요(확인 못 함)");
  if (results.some((r) => r.status === "fail") || !results.some((r) => r.status === "pass")) process.exitCode = 1;
};

/** The command line to run this same deploy again in the foreground: everything after the runtime, minus `--background`. */
export const backgroundArgv = (argv: readonly string[]): string[] => argv.slice(1).filter((a) => a !== "--background");

/** Runs this same deploy as its own session, detached from the caller: the lead pane stays free to answer the room
 * scenarios, and a restart of the caller's own service (the 도리방 listener) cannot take the deploy down with it. */
const startInBackground = (config: DoriConfig): void => {
  // A deploy already running answers now, instead of a second one queueing behind it for up to an hour.
  try {
    const held = JSON.parse(readFileSync(join(config.stateDir, "eval", "deploy.lock"), "utf8")) as { pid?: number };
    if (held.pid) {
      process.kill(held.pid, 0);
      console.log(`DEPLOY_BUSY pid ${held.pid}: 이미 배포가 돌고 있어요(그 결과가 도리방과 리드에게 와요)`);
      process.exitCode = 1;
      return;
    }
  } catch {
    // no lock, or its holder is gone: start
  }
  const log = join(dirname(config.stateDir), "logs", "deploy.log");
  mkdirSync(dirname(log), { recursive: true });
  const fd = openSync(log, "a");
  const args = backgroundArgv(process.argv);
  let p: ReturnType<typeof Bun.spawn>;
  try {
    // From the state folder: the caller's folder (a closed lane's worktree) may already be gone.
    p = Bun.spawn([process.execPath, ...args], {
      stdio: ["ignore", fd, fd],
      detached: true,
      env: process.env,
      cwd: config.stateDir,
    });
  } catch (e) {
    console.log(`DEPLOY_NOT_STARTED ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
    return;
  }
  p.unref();
  console.log(`DEPLOY_STARTED pid ${p.pid} (결과는 도리방으로, 기록 ${log})`);
};

const deployCmd: Command = async ({ values, config }) => {
  if (values["only"] !== undefined) die("--only belongs to eval: deploy always runs its own scenarios");
  if (values["background"] === true) return startInBackground(config);
  const c = config as DeployConfig;
  const fx = cfgOf(config);
  const lockPath = join(config.stateDir, "eval", "deploy.lock");
  const leftOut: string[] = [];
  mkdirSync(join(config.stateDir, "eval"), { recursive: true });
  try {
    const r = await deploy(
      {
        git: (args) => run(["git", "-C", c.liveRepo ?? fx.live, ...args], { timeoutMs: 120_000 }),
        restart: () => {
          leftOut.length = 0;
          return restartAll(config, c.liveEval?.restart ?? RESTART, undefined, leftOut);
        },
        leftOut: () => leftOut,
        install: () => installIn(c.liveRepo ?? fx.live),
        settle: () => Bun.sleep(c.liveEval?.settleMs ?? 20_000),
        evaluate: () => runEval(realDeps(config), evalSettings(config), DEPLOY_SCENARIOS, SHARES_SAFARI),
        tell: (text) => tell(config, text),
        state: stateIn(config),
        // A deploy holds it for its whole check (tens of minutes); one left by a dead run is taken over after 2 hours.
        lock: () => takeLock(lockPath, Date.now(), 2 * 3_600_000),
        pause: (ms) => Bun.sleep(ms),
      },
      {
        remote: c.liveEval?.remote ?? fx.remote,
        branch: c.deployBranch ?? fx.branch,
        force: values["force"] === true,
        evaluate: values["no-eval"] !== true,
      },
    );
    console.log(`DEPLOY ${r.outcome} ${r.from.slice(0, 7)} -> ${r.to.slice(0, 7)}`);
    if (r.outcome !== "nothing" && r.outcome !== "deployed") process.exitCode = 1;
  } catch (e) {
    // Run in the background by the fixer, an error here would otherwise reach only a log file.
    await tell(config, `[배포] 배포 중 오류로 멈췄어요: ${e instanceof Error ? e.message : String(e)}`.slice(0, 400));
    process.exitCode = 1;
  }
};

export const evalCommands: Readonly<Record<string, Command>> = { eval: evalCmd, deploy: deployCmd };

/** dori right: which machine may answer, and handing that over. */
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { AnswerRight } from "./answer-right.ts";
import { type Cli, type Command, die } from "./cli-context.ts";
import { configPath, type DoriConfig, loadConfig } from "./config.ts";
import { CHANGED, handoverText, readHandover } from "./handover.ts";
import { machineId, machineName } from "./machine-name.ts";
import { type Clock, realClock, runtimesOf } from "./run.ts";

let ownName: string | undefined;

/** The right this machine must hold before it writes; undefined when the config does not ask for one. */
export const answerRight = (config: DoriConfig, clock: Clock = realClock): AnswerRight | undefined => {
  if (config.answerRight !== "required") return undefined;
  ownName ??= machineName(machineId());
  return new AnswerRight(config.stateDir, ownName, clock);
};

/**
 * For a command that keeps running: the setting may come after it started, and a watch that did not notice would go on
 * reading through a hand-over. A config that cannot be read stops only a watch that needs the right: the others go on
 * as they did before there was one.
 */
export const watchedRight = (config: DoriConfig) => {
  let needed = answerRight(config) !== undefined;
  const now = async () => {
    let read: DoriConfig;
    try {
      // No file reads as no setting, but one that a tool is just replacing is no word that the setting is gone.
      if (needed && !existsSync(configPath())) throw new Error(`${configPath()} is not there`);
      read = await loadConfig();
    } catch (e) {
      if (needed) throw e;
      return undefined;
    }
    // Known before the right is built: where it cannot be had, this watch stops, and stays stopped.
    needed = read.answerRight === "required";
    return answerRight(read);
  };
  const write = async <T>(send: () => Promise<T>): Promise<T> => {
    const held = await now();
    return held ? held.write(send) : send();
  };
  return { now, write };
};

const SETTLE_MS = 5_000;

/** Idle on two looks in a row: a line a watch has just printed takes a moment to reach the lead. */
export const settledBy = (idle: () => Promise<boolean>, clock: Clock) => async (): Promise<boolean> => {
  const first = await idle();
  await clock.sleep(SETTLE_MS);
  return first && (await idle());
};

export const leadIdle = ({ config, deps }: Pick<Cli, "config" | "deps">) => {
  const lead = runtimesOf(deps).lead;
  return async () => {
    const { status } = await lead.probe({ runtime: lead.kind, id: config.leadPane });
    return status === "idle" || status === "done";
  };
};

const handoverFile = (config: DoriConfig, to: string) => join(config.stateDir, `answer-right-to-${to}.json`);

export const right: Command = async (cli) => {
  const { config, positionals, values, opt } = cli;
  const [verb, target] = positionals;
  const held = answerRight(config) ?? die('answerRight is not "required" in the config: this machine always answers');
  if (verb === undefined) {
    const { holder, epoch, to } = held.state();
    const who =
      holder === held.machine ? "this machine answers" : `this machine only waits${to ? ` (given to ${to})` : ""}`;
    console.log(`RIGHT machine=${held.machine} epoch=${epoch} ${who}`);
  } else if (verb === "give") {
    const to = target ?? die("usage: dori right give <machine> (the other machine prints its name with: dori right)");
    if (!config.leadPane && !values["lead-idle"])
      die("no leadPane in the config, so you have to look at the lead yourself: pass --lead-idle, and do what it says");
    if (!/^[0-9a-f]{12}$/.test(to)) die(`${to} is not a machine name: \`dori right\` on the other machine prints it`);
    const settled = values["lead-idle"] ? "a person looks" : settledBy(leadIdle(cli), cli.deps.clock);
    const wait = Number(opt("wait") ?? 300);
    if (!(wait >= 0 && Number.isFinite(wait))) die("--wait must be a number of seconds");
    const handover = await held.give(to, settled, wait * 1000);
    const file = handoverFile(config, to);
    writeFileSync(file, handoverText(handover), { mode: 0o600 });
    // `take --alone` records first and then removes the file, so one of the two sees the other.
    const { holder, epoch } = held.state();
    if (holder !== null || epoch !== handover.epoch) {
      rmSync(file, { force: true });
      die(CHANGED);
    }
    console.log(`GIVEN epoch=${handover.epoch} ${file}\nNobody answers until ${to} runs: dori right take <that file>`);
  } else if (verb === "take" && values["alone"]) {
    if (target) die("take either the hand-over file or --alone: with --alone the file would not be read");
    const given = await held.takeAlone();
    if (given) rmSync(handoverFile(config, given), { force: true });
    const other = given ? `${given}, where the file from here still works until then` : "the other one";
    console.log(`TAKEN this machine answers; run \`dori right drop\` on ${other}, before its Dori starts again`);
  } else if (verb === "take") {
    const file =
      target ?? die("usage: dori right take <file> | dori right take --alone (no other machine answers: I looked)");
    await held.take(readHandover(file));
    console.log("TAKEN this machine answers");
  } else if (verb === "drop") {
    await held.drop();
    console.log("DROPPED this machine does not answer");
  } else die("usage: dori right [give <machine> [--wait SECONDS] [--lead-idle] | take <file> | take --alone | drop]");
};

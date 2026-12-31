import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { type Command, die } from "./cli-context.ts";
import { configPath } from "./config.ts";
import { realClock, run } from "./run.ts";
import { type Host, install, render, type Target, uninstall, writeFiles } from "./service/install.ts";
import { status } from "./service/status.ts";
import { parseServices, type Service, ServiceError } from "./service/table.ts";

/** Beside config.json, so DORI_CONFIG moves both. Absolute: every installed file names it as its owner. */
const tablePath = (): string => resolve(dirname(configPath()), "services.json");

const readTable = (): Service[] => {
  const path = tablePath();
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    throw new ServiceError(`${path} does not exist; references/services.example.json shows one`);
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (e) {
    throw new ServiceError(`${path} is not valid JSON: ${e instanceof Error ? e.message : String(e)}`);
  }
  return parseServices(value);
};

/** The machine's zone, not this process's TZ; undefined when the system does not say. */
const machineZone = (): string | undefined => {
  try {
    return /zoneinfo\/(.+)$/.exec(realpathSync("/etc/localtime"))?.[1];
  } catch {
    return undefined;
  }
};

const ownCgroup = (): string | undefined => {
  try {
    return readFileSync("/proc/self/cgroup", "utf8").trim();
  } catch {
    return undefined;
  }
};

const thisHost = (): Host => {
  const target: Target | undefined = { darwin: "launchd" as const, linux: "systemd" as const }[
    process.platform as string
  ];
  if (target === undefined) throw new ServiceError(`dori service needs launchd or systemd, not ${process.platform}`);
  const home = homedir();
  const { uid, username } = userInfo();
  const units = join(process.env["XDG_CONFIG_HOME"] || join(home, ".config"), "systemd", "user");
  return {
    target,
    table: tablePath(),
    home,
    dir: target === "launchd" ? join(home, "Library", "LaunchAgents") : units,
    uid,
    user: username,
    zone: machineZone(),
    pid: process.pid,
    cgroup: ownCgroup(),
    run,
    clock: realClock,
  };
};

/** The names of the table's services that are down, for `dori lead-wake`; empty where nothing runs as a service. */
export async function servicesDown(): Promise<string> {
  if (!existsSync(tablePath())) return "";
  try {
    const host = { ...thisHost(), run: (argv: readonly string[]) => run(argv, { timeoutMs: 10_000 }) };
    const { lines } = await status(readTable(), host);
    return lines.flatMap((line) => /^DOWN (\S+)/.exec(line)?.[1] ?? []).join(" ");
  } catch (e) {
    return `not checked: ${e instanceof Error ? e.message : String(e)}`;
  }
}

export const service: Command = async ({ key: action, opt, need }) => {
  const print = (lines: readonly string[]): void => lines.forEach((line) => console.log(line));
  try {
    if (action === "render") {
      const target = need("target");
      if (target !== "launchd" && target !== "systemd") return die("--target must be launchd or systemd");
      const zone = process.platform === "darwin" ? machineZone() : undefined;
      const files = render(readTable(), { target, home: opt("home") ?? homedir(), table: tablePath(), zone });
      writeFiles(need("out"), files);
      print(Object.keys(files).sort());
    } else if (action === "install") print(await install(readTable(), thisHost()));
    else if (action === "uninstall") print(await uninstall(thisHost()));
    else if (action === "status") {
      const r = await status(readTable(), thisHost());
      print(r.lines);
      if (!r.ok) process.exitCode = 1;
    } else
      die("usage: dori service install | uninstall | status | render --target launchd|systemd --out DIR [--home DIR]");
  } catch (e) {
    if (e instanceof ServiceError) die(e.message);
    throw e;
  }
};

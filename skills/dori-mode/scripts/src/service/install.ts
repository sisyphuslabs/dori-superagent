import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { Clock, Runner } from "../run.ts";
import { LIMIT_WORK } from "../work-slice.ts";
import { launchdFiles } from "./launchd.ts";
import { starter, systemdFiles } from "./systemd.ts";
import { markOf, type Service, ServiceError, servicesFor } from "./table.ts";

export type Target = "launchd" | "systemd";
export type Host = {
  readonly target: Target;
  /** The path of the table these services come from. */
  readonly table: string;
  readonly home: string;
  /** Where the user's launchd agents or systemd units live. */
  readonly dir: string;
  readonly uid: number;
  readonly user: string;
  /** The machine's time zone, when it is known. */
  readonly zone?: string | undefined;
  /** `laneScope` is set: under systemd the services share one memory limit beside the lanes. */
  readonly limited?: boolean;
  /** This process: its id, and on Linux the control group it runs in. */
  readonly pid: number;
  readonly cgroup?: string | undefined;
  readonly run: Runner;
  readonly clock: Pick<Clock, "sleep">;
};

export const render = (
  services: readonly Service[],
  { target, home, table, zone, limited }: Pick<Host, "target" | "home" | "table" | "zone" | "limited">,
): Record<string, string> =>
  Object.assign(
    {},
    ...servicesFor(services, target === "launchd" ? "darwin" : "linux", home).map((s) =>
      target === "launchd" ? launchdFiles(s, table, zone) : systemdFiles(s, table, limited),
    ),
  );

/** Written whole or not at all, and readable by this user only: `env` may hold what others should not read. */
export function writeFiles(dir: string, files: Readonly<Record<string, string>>): void {
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    const tmp = join(dir, `.${name}.${process.pid}.tmp`);
    writeFileSync(tmp, text, { mode: 0o600 });
    renameSync(tmp, join(dir, name));
  }
}

/** Anything with this name, a link to nowhere included. */
const present = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false }) !== undefined;
/** Written from this host's table; one from another table is as much someone else's as a file made by hand. */
const ours = (h: Host, path: string): boolean =>
  lstatSync(path, { throwIfNoEntry: false })?.isFile() === true &&
  readFileSync(path, "utf8").split("\n", 3).join("\n").includes(markOf(h.table));
export const SUFFIX: Readonly<Record<Target, RegExp>> = { launchd: /\.plist$/, systemd: /\.(service|timer|path)$/ };

/** The files here that this table's install wrote. */
export const written = (h: Host): string[] =>
  existsSync(h.dir)
    ? readdirSync(h.dir)
        .filter((f) => SUFFIX[h.target].test(f) && ours(h, join(h.dir, f)))
        .sort()
    : [];

/**
 * Files written but not yet taken over by the supervisor. An install that failed in between leaves the list, so the
 * next one finishes the job instead of reading the new files as nothing to do.
 */
const pendingFile = (h: Host): string => join(h.dir, `.dori-service.${Bun.hash(h.table).toString(16)}.pending`);
export const pending = (h: Host): string[] =>
  existsSync(pendingFile(h)) ? readFileSync(pendingFile(h), "utf8").split("\n").filter(Boolean) : [];

/** These are applied: a later failure leaves only the rest for the next install, which then restarts only the rest. */
function applied(h: Host, files: readonly string[]): void {
  const left = pending(h).filter((f) => !files.includes(f));
  if (left.length === 0) rmSync(pendingFile(h), { force: true });
  else writeFileSync(pendingFile(h), `${left.join("\n")}\n`);
}

async function must(h: Host, argv: readonly string[]): Promise<void> {
  const r = await h.run(argv);
  if (r.code !== 0) throw new ServiceError(`${argv.join(" ")}: ${r.err || r.out || `exit ${r.code}`}`);
}
const systemctl = async (h: Host, verb: readonly string[], units: readonly string[]): Promise<void> => {
  if (units.length > 0) await must(h, ["systemctl", "--user", ...verb, ...units]);
};
const agent = (h: Host, file: string): string => `gui/${h.uid}/${file.replace(SUFFIX.launchd, "")}`;

const STOP_WAIT = 60;
const loaded = async (h: Host, file: string): Promise<boolean> =>
  (await h.run(["launchctl", "print", agent(h, file)])).code === 0;

/** bootout only asks: the old agent is there until its program has ended, and a new one is refused until then. */
async function unload(h: Host, file: string): Promise<void> {
  if (!(await loaded(h, file))) return;
  await h.run(["launchctl", "bootout", agent(h, file)]);
  for (let i = 0; i < STOP_WAIT; i++) {
    if (!(await loaded(h, file))) return;
    await h.clock.sleep(500);
  }
  throw new ServiceError(`${file} is still ending after ${STOP_WAIT / 2} s; run dori service install again`);
}

/** A unit systemd refused to load has nothing to stop. It must not keep its file, or no later install gets past it. */
async function stopUnits(h: Host, units: readonly string[]): Promise<void> {
  const stop = (names: readonly string[]) => h.run(["systemctl", "--user", "disable", "--now", ...names]);
  if (units.length === 0 || (await stop(units)).code === 0) return;
  for (const unit of units) {
    const r = await stop([unit]);
    if (r.code !== 0 && !/not loaded/i.test(r.err))
      throw new ServiceError(`systemctl --user disable --now ${unit}: ${r.err}`);
  }
}

async function remove(h: Host, files: readonly string[]): Promise<void> {
  if (h.target === "systemd") await stopUnits(h, files);
  else for (const f of files) await unload(h, f);
  for (const f of files) rmSync(join(h.dir, f), { force: true });
  if (h.target === "systemd" && files.length > 0) await must(h, ["systemctl", "--user", "daemon-reload"]);
}

/**
 * Restarting a service ends what runs inside it. An agent works in a pane of the herdr it may be about to restart, and
 * its install would die half way, with launchd holding no herdr at all.
 */
async function refuseFromInside(h: Host, names: readonly string[]): Promise<void> {
  let inside: string | undefined;
  if (h.target === "systemd") inside = names.find((n) => h.cgroup?.split("/").includes(`${n}.service`));
  else {
    const rows = (await h.run(["ps", "-A", "-o", "pid=,ppid="])).out.split("\n").map((l) => l.trim().split(/\s+/));
    const parent = new Map(rows.map(([pid, ppid]) => [Number(pid), Number(ppid)]));
    const above = new Set<number>();
    for (let pid = h.pid; pid > 1 && !above.has(pid); pid = parent.get(pid) ?? 0) above.add(pid);
    for (const n of names) {
      const pid = Number(/^\tpid = (\d+)$/m.exec((await h.run(["launchctl", "print", agent(h, n)])).out)?.[1]);
      if (above.has(pid)) inside ??= n;
    }
  }
  if (inside !== undefined)
    throw new ServiceError(
      `this runs inside ${inside}, which it would restart or stop, ending itself half way; nothing was changed. Run it from a shell outside ${inside}.`,
    );
}

/** Makes this machine run exactly the table's services. Running it again changes nothing and starts nothing twice. */
export async function install(all: readonly Service[], h: Host): Promise<string[]> {
  const services = servicesFor(all, h.target === "launchd" ? "darwin" : "linux", h.home);
  const files = render(all, h);
  const names = Object.keys(files);
  const at = (f: string): string => join(h.dir, f);
  const foreign = names.filter((f) => present(at(f)) && !ours(h, at(f)));
  if (foreign.length > 0)
    throw new ServiceError(
      `not written from ${h.table}, so nothing was changed: ${foreign.map(at).join(", ")}. Move it aside or rename the service.`,
    );
  // launchd knows an agent by its label: one loaded from a file of another name would be stopped in its place.
  if (h.target === "launchd")
    for (const f of names)
      if (!present(at(f)) && (await loaded(h, f)))
        throw new ServiceError(
          `${agent(h, f)} is already loaded from another file, so nothing was changed. Unload it or rename the service.`,
        );
  const before = new Map(names.filter((f) => present(at(f))).map((f) => [f, readFileSync(at(f), "utf8")]));
  const changed = names.filter((f) => before.get(f) !== files[f]);
  const gone = written(h).filter((f) => !names.includes(f));
  const fresh = [...new Set([...changed, ...pending(h).filter((f) => names.includes(f))])];
  await refuseFromInside(h, [...new Set([...fresh, ...gone].map((f) => f.replace(SUFFIX[h.target], "")))]);
  if (h.limited && h.target === "systemd") await must(h, LIMIT_WORK);
  // Neither system makes the folder of a log file; without it the service does not start.
  for (const file of services.flatMap((s) => [s.out, s.err])) if (file) mkdirSync(dirname(file), { recursive: true });
  mkdirSync(h.dir, { recursive: true });
  if (fresh.length > 0) writeFileSync(pendingFile(h), `${fresh.join("\n")}\n`);
  // A service that started by itself and is now started by a timer would go on running, and block the timer's start.
  const starts = (text: string | undefined): boolean => text?.includes("\n[Install]\n") === true;
  if (h.target === "systemd")
    await systemctl(
      h,
      ["disable", "--now"],
      changed.filter((f) => starts(before.get(f)) && !starts(files[f])),
    );
  await remove(h, gone);
  // What failed last time may have left the table since; then nothing is left to finish.
  if (fresh.length === 0) rmSync(pendingFile(h), { force: true });
  writeFiles(h.dir, Object.fromEntries(changed.map((f) => [f, files[f] ?? ""])));
  if (h.target === "launchd") {
    for (const f of names) {
      if (fresh.includes(f)) await unload(h, f);
      else if (await loaded(h, f)) continue;
      await must(h, ["launchctl", "bootstrap", `gui/${h.uid}`, at(f)]);
      applied(h, [f]);
    }
  } else {
    await must(h, ["systemctl", "--user", "daemon-reload"]);
    const own = (s: Service): string[] => [...new Set([starter(s), ...(s.alsoAtLogin ? [`${s.name}.service`] : [])])];
    await systemctl(h, ["enable"], services.flatMap(own));
    const filesOf = (s: Service): string[] => fresh.filter((f) => f.replace(SUFFIX.systemd, "") === s.name);
    const isFresh = (s: Service): boolean => filesOf(s).length > 0;
    // --no-block: a job that runs at login would otherwise hold the install until it is done.
    for (const s of services.filter(isFresh)) {
      await systemctl(h, ["restart", "--no-block"], own(s));
      applied(h, filesOf(s));
    }
    // One that is down comes up again; a login service that ended stays ended.
    const down = services.filter((s) => !isFresh(s) && s.when !== "login").map(starter);
    await systemctl(h, ["start", "--no-block"], down);
  }
  return [`SERVICES ${services.length} changed=${fresh.length} removed=${gone.length}`, ...(await lingerWarning(h))];
}

/** Without lingering, systemd ends a user's services at the last logout and starts none at boot. */
export async function lingerWarning(h: Host): Promise<string[]> {
  if (h.target !== "systemd") return [];
  const r = await h.run(["loginctl", "show-user", h.user, "--property=Linger", "--value"]);
  return r.out === "yes"
    ? []
    : [
        `WARN lingering is off: these stop when you log out and do not start at boot. Run: sudo loginctl enable-linger ${h.user}`,
      ];
}

export async function uninstall(h: Host): Promise<string[]> {
  const files = written(h);
  await refuseFromInside(h, [...new Set(files.map((f) => f.replace(SUFFIX[h.target], "")))]);
  await remove(h, files);
  rmSync(pendingFile(h), { force: true });
  return [`SERVICES 0 removed=${files.length}`];
}

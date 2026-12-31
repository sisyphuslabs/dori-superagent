/** The services a Dori home keeps: one table (`services.json`), read here, rendered by launchd.ts and systemd.ts. */
export class ServiceError extends Error {}

/** `always` is kept alive, `login` starts once, the others run a job: every N seconds, at set times, when a folder fills. */
export type When =
  | "always"
  | "login"
  | { readonly every: number }
  | { readonly at: readonly string[] }
  | { readonly queue: readonly string[] };

export type Service = {
  readonly name: string;
  readonly run: readonly string[];
  readonly when: When;
  /** A job that also runs once at login. */
  readonly alsoAtLogin?: boolean;
  /** Where it runs; absent = on both systems. */
  readonly only?: "darwin" | "linux";
  readonly cwd?: string;
  /** `TZ` here is also the time zone of `at` under systemd; launchd knows only the machine's own. */
  readonly env?: Readonly<Record<string, string>>;
  /** Log files; absent = the system's own log. */
  readonly out?: string;
  readonly err?: string;
  readonly restartSec?: number;
  readonly nice?: number;
  readonly lowIo?: boolean;
  /** The program can replace itself with a new process, as herdr does in an update: the service lives while any of its processes does. */
  readonly handsOver?: boolean;
  /** Processes it started stay when it ends. */
  readonly keepChildren?: boolean;
  /** launchd only: `Interactive` for a program a person waits on, and `Aqua` for one that needs the desktop. */
  readonly processType?: string;
  readonly session?: string;
};

export type Clock = { readonly weekday?: number; readonly hour: number; readonly minute: number };

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
export const dayName = (weekday: number): string => DAYS[weekday] ?? "";

/** `06:00` every day, or `Mon 06:00` every week. */
export function parseClock(text: string): Clock {
  const [, day, hour, minute] = /^(?:(Sun|Mon|Tue|Wed|Thu|Fri|Sat) )?([01]\d|2[0-3]):([0-5]\d)$/.exec(text) ?? [];
  if (hour === undefined || minute === undefined)
    throw new ServiceError(`"${text}" is not a time: write 06:00 for every day, or Mon 06:00 for every week`);
  return {
    ...(day === undefined ? {} : { weekday: DAYS.findIndex((d) => d === day) }),
    hour: Number(hour),
    minute: Number(minute),
  };
}

const text = (v: unknown): boolean => typeof v === "string" && v !== "" && !/[\n\r\0]/.test(v);
const list = (v: unknown): boolean => Array.isArray(v) && v.length > 0 && v.every(text);
/** Absolute, or in the home: a supervisor has no current directory to start from. */
const place = (v: unknown): boolean => text(v) && /^(?:~$|~?\/)/.test(v as string);
const whole = (v: unknown): boolean => Number.isSafeInteger(v) && (v as number) > 0;
const flag = (v: unknown): boolean => typeof v === "boolean";
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

const oneOf = (when: Record<string, unknown>): boolean => {
  const [kind, ...more] = Object.keys(when);
  if (more.length > 0) return false;
  if (kind === "every") return whole(when[kind]);
  return (
    (kind === "at" || kind === "queue") && list(when[kind]) && (kind === "at" || (when[kind] as unknown[]).every(place))
  );
};

const envEntry = (k: string, v: unknown): boolean => /^[A-Za-z_]\w*$/.test(k) && (v === "" || text(v));

const FIELDS: Readonly<Record<string, (v: unknown) => boolean>> = {
  // The name becomes a file name and a unit name, so it holds nothing either would read as more than a name.
  name: (v) => typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(v),
  run: (v) => list(v) && place((v as string[])[0]),
  when: (v) => v === "always" || v === "login" || (isRecord(v) && oneOf(v)),
  alsoAtLogin: flag,
  only: (v) => v === "darwin" || v === "linux",
  cwd: place,
  env: (v) => isRecord(v) && Object.entries(v).every(([k, x]) => envEntry(k, x)),
  out: place,
  err: place,
  restartSec: whole,
  nice: (v) => Number.isSafeInteger(v) && (v as number) >= -20 && (v as number) <= 19,
  lowIo: flag,
  keepChildren: flag,
  handsOver: flag,
  processType: (v) => ["Background", "Standard", "Adaptive", "Interactive"].includes(v as string),
  session: (v) => v === "Aqua",
};

/** `env` and `run` can hold a token, so what they hold is never printed. */
function wrong(key: string, v: unknown): string {
  if (key === "run") return '"run" must be a list of texts, the first an absolute or ~/ path';
  if (key !== "env") return `"${key}" cannot be ${JSON.stringify(v)}`;
  const names = isRecord(v) ? Object.keys(v).filter((k) => !envEntry(k, v[k])) : [];
  return `"env" must map names to one-line texts${names.length > 0 ? `; not so: ${names.join(", ")}` : ""}`;
}

/** Reads the table. A wrong or misspelt entry stops here with its name: a service left out quietly is found by its absence. */
export function parseServices(value: unknown): Service[] {
  if (!Array.isArray(value)) throw new ServiceError("the service table must be a JSON array");
  const names = new Set<string>();
  return value.map((entry: unknown, index) => {
    const where = isRecord(entry) && typeof entry["name"] === "string" ? entry["name"] : `entry ${index + 1}`;
    if (!isRecord(entry)) throw new ServiceError(`${where}: must be an object`);
    for (const key of ["name", "run", "when"])
      if (entry[key] === undefined) throw new ServiceError(`${where}: "${key}" is missing`);
    for (const [key, v] of Object.entries(entry)) {
      const ok = FIELDS[key];
      if (!ok) throw new ServiceError(`${where}: unknown setting "${key}"`);
      if (!ok(v)) throw new ServiceError(`${where}: ${wrong(key, v)}`);
    }
    const service = entry as unknown as Service;
    if (typeof service.when === "object" && "at" in service.when) service.when.at.forEach(parseClock);
    if (service.handsOver && typeof service.when === "object")
      throw new ServiceError(`${where}: "handsOver" is for "always" and "login" only`);
    if (names.has(service.name)) throw new ServiceError(`${where}: named twice`);
    names.add(service.name);
    return service;
  });
}

/** `~` at the start of a path, or of any path in a `:` list, is the home of the machine it is rendered on. */
const home = (value: string, dir: string): string =>
  value.replace(/(^|:)~(?=\/|:|$)/g, (_, before: string) => before + dir);

export function withHome(s: Service, dir: string): Service {
  const at = (v: string): string => home(v, dir);
  return {
    ...s,
    run: s.run.map(at),
    ...(typeof s.when === "object" && "queue" in s.when ? { when: { queue: s.when.queue.map(at) } } : {}),
    ...(s.cwd === undefined ? {} : { cwd: at(s.cwd) }),
    ...(s.out === undefined ? {} : { out: at(s.out) }),
    ...(s.err === undefined ? {} : { err: at(s.err) }),
    ...(s.env === undefined ? {} : { env: Object.fromEntries(Object.entries(s.env).map(([k, v]) => [k, at(v)])) }),
  };
}

export const servicesFor = (all: readonly Service[], platform: "darwin" | "linux", dir: string): Service[] =>
  all.filter((s) => s.only === undefined || s.only === platform).map((s) => withHome(s, dir));

/**
 * The line that says which table a file belongs to: only that table's install replaces or removes it, so two Dori homes
 * on one machine leave each other alone. A property list is XML, whose comments may not hold a double dash.
 */
export const markOf = (table: string): string =>
  `written by dori service from ${table.replaceAll("--", "-%2D")}; change that file and run dori service install`;

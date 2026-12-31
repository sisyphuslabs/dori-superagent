import { WORK_SLICE } from "../work-slice.ts";
import { type Clock, dayName, markOf, parseClock, type Service, ServiceError } from "./table.ts";

/** systemd reads `%` as a specifier everywhere, and `$` as a variable in a command line. */
const quote = (s: string): string => `"${s.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%")}"`;
const word = (s: string): string => quote(s).replaceAll("$", () => "$$");
const path = (s: string): string => s.replaceAll("%", "%%");
const two = (n: number): string => String(n).padStart(2, "0");

const calendar = (c: Clock, zone: string | undefined): string =>
  [
    ...(c.weekday === undefined ? [] : [dayName(c.weekday)]),
    "*-*-*",
    `${two(c.hour)}:${two(c.minute)}:00`,
    ...(zone === undefined ? [] : [zone]),
  ].join(" ");

const log = (key: string, file: string | undefined): string[] =>
  file === undefined ? [] : [`${key}=${file === "/dev/null" ? "null" : `append:${path(file)}`}`];

const unit = (table: string, sections: Readonly<Record<string, readonly string[]>>): string =>
  `# ${markOf(table)}\n${Object.entries(sections)
    .filter(([, lines]) => lines.length > 0)
    .map(([name, lines]) => `\n[${name}]\n${lines.join("\n")}\n`)
    .join("")}`;

/** The unit that starts by itself: the service, or the timer or path that starts it. */
export const starter = (s: Service): string =>
  typeof s.when === "string" ? `${s.name}.service` : `${s.name}.${"queue" in s.when ? "path" : "timer"}`;

/** The systemd user units of one service, by file name. */
/** systemd drops a time whose zone it does not know, and refuses the timer once files are already written. */
function checkZone(s: Service): void {
  const zone = s.env?.["TZ"];
  if (zone === undefined || typeof s.when !== "object" || !("at" in s.when)) return;
  const same = Intl.supportedValuesOf("timeZone").find((known) => known.toLowerCase() === zone.toLowerCase());
  try {
    if (same === undefined ? /^[A-Z]/.test(zone) : same === zone)
      return void new Intl.DateTimeFormat("en", { timeZone: zone });
  } catch {
    // Not a zone; said below with the ones that differ in case or are an offset.
  }
  throw new ServiceError(`${s.name}: env.TZ ${JSON.stringify(zone)} is not a time zone such as Asia/Seoul`);
}

export function systemdFiles(s: Service, table: string, limited = false): Record<string, string> {
  checkZone(s);
  const { when } = s;
  const job = typeof when === "object";
  const description = `Description=Dori service ${s.name}`;
  const service = unit(table, {
    // launchd never gives up on a service it keeps alive, and neither does this: one that gave up during a network cut
    // would stay down. `dori service status` shows how often it was started again.
    Unit: [description, "StartLimitIntervalSec=0"],
    Service: [
      `Type=${job ? "oneshot" : "exec"}`,
      `ExecStart=${s.run.map(word).join(" ")}`,
      ...(when === "always" ? ["Restart=always", `RestartSec=${s.restartSec ?? 10}`] : []),
      // A folder that is not empty when the job ends starts it again at once; launchd waits ten seconds.
      ...(job && "queue" in when
        ? [`ExecStopPost=/bin/sleep ${s.restartSec ?? 10}`, `TimeoutStopSec=${(s.restartSec ?? 10) + 60}`]
        : []),
      // By default one process over the memory limit ends the whole unit, its neighbours included.
      "OOMPolicy=continue",
      // These two hold or start what outlives them: the terminal server, the lead.
      ...(limited && !s.handsOver && !s.keepChildren ? [`Slice=${WORK_SLICE}`] : []),
      // A job goes before a lane when the whole machine runs out; a service that is kept alive holds little.
      ...(limited && job && !s.keepChildren ? ["OOMScoreAdjust=600"] : []),
      ...(s.handsOver ? ["ExitType=cgroup"] : []),
      ...(s.keepChildren ? ["KillMode=process"] : []),
      ...(s.cwd === undefined ? [] : [`WorkingDirectory=${path(s.cwd)}`]),
      ...Object.entries(s.env ?? {}).map(([k, v]) => `Environment=${quote(`${k}=${v}`)}`),
      ...log("StandardOutput", s.out),
      ...log("StandardError", s.err),
      ...(s.nice === undefined ? [] : [`Nice=${s.nice}`]),
      ...(s.lowIo ? ["IOSchedulingClass=idle"] : []),
    ],
    Install: !job || s.alsoAtLogin ? ["WantedBy=default.target"] : [],
  });
  const files = { [`${s.name}.service`]: service };
  if (!job) return files;
  if ("queue" in when)
    return {
      ...files,
      [starter(s)]: unit(table, {
        Unit: [description],
        Path: [...when.queue.map((dir) => `DirectoryNotEmpty=${path(dir)}`), "MakeDirectory=yes"],
        Install: ["WantedBy=paths.target"],
      }),
    };
  return {
    ...files,
    [starter(s)]: unit(table, {
      Unit: [description],
      Timer:
        "every" in when
          ? // Not OnActiveSec: every daemon-reload starts that one again, and the first run may never come.
            [`OnStartupSec=${when.every}`, `OnUnitActiveSec=${when.every}`, "AccuracySec=1s"]
          : // A time that passed while the machine was off runs once when it is back, as launchd does after sleep.
            [
              ...when.at.map((t) => `OnCalendar=${calendar(parseClock(t), s.env?.["TZ"])}`),
              "Persistent=true",
              "AccuracySec=1s",
            ],
      Install: ["WantedBy=timers.target"],
    }),
  };
}

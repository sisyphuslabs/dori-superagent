import { markOf, parseClock, type Service, ServiceError } from "./table.ts";

type Plist = string | number | boolean | readonly Plist[] | { readonly [key: string]: Plist };

const escape = (s: string): string => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

function xml(value: Plist, pad = ""): string {
  if (typeof value === "string") return `${pad}<string>${escape(value)}</string>`;
  if (typeof value === "number") return `${pad}<integer>${value}</integer>`;
  if (typeof value === "boolean") return `${pad}<${value}/>`;
  if (Array.isArray(value)) return `${pad}<array>\n${value.map((v) => xml(v, `${pad}  `)).join("\n")}\n${pad}</array>`;
  const rows = Object.entries(value).map(([k, v]) => `${pad}  <key>${escape(k)}</key>\n${xml(v, `${pad}  `)}`);
  return `${pad}<dict>\n${rows.join("\n")}\n${pad}</dict>`;
}

/** The launchd agent of one service, as the dictionary its property list holds. */
export function launchdAgent(s: Service): Record<string, Plist> {
  const { when } = s;
  const clocks =
    typeof when === "object" && "at" in when
      ? when.at.map(parseClock).map((c) => ({
          ...(c.weekday === undefined ? {} : { Weekday: c.weekday }),
          Hour: c.hour,
          Minute: c.minute,
        }))
      : [];
  return {
    Label: s.name,
    ProgramArguments: s.run,
    RunAtLoad: typeof when === "string" || s.alsoAtLogin === true,
    ...(when === "always" ? { KeepAlive: true } : {}),
    ...(typeof when === "object" && "every" in when ? { StartInterval: when.every } : {}),
    ...(clocks[0] === undefined ? {} : { StartCalendarInterval: clocks.length === 1 ? clocks[0] : clocks }),
    ...(typeof when === "object" && "queue" in when ? { QueueDirectories: when.queue } : {}),
    ...(s.restartSec === undefined ? {} : { ThrottleInterval: s.restartSec }),
    ...(s.cwd === undefined ? {} : { WorkingDirectory: s.cwd }),
    ...(s.env === undefined ? {} : { EnvironmentVariables: s.env }),
    ...(s.out === undefined ? {} : { StandardOutPath: s.out }),
    ...(s.err === undefined ? {} : { StandardErrorPath: s.err }),
    ...(s.nice === undefined ? {} : { Nice: s.nice }),
    ...(s.lowIo === undefined ? {} : { LowPriorityIO: s.lowIo }),
    ...(s.keepChildren === undefined ? {} : { AbandonProcessGroup: s.keepChildren }),
    ...(s.processType === undefined ? {} : { ProcessType: s.processType }),
    ...(s.session === undefined ? {} : { LimitLoadToSessionType: s.session }),
  };
}

/** launchd reads times in the machine's zone only, and a converted time would be an hour off half the year. */
function checkZone(s: Service, zone: string | undefined): void {
  const wanted = s.env?.["TZ"];
  if (typeof s.when === "object" && "at" in s.when && wanted !== undefined && wanted !== zone)
    throw new ServiceError(
      `${s.name}: launchd runs "at" in the machine's own zone (${zone ?? "not known here"}), not in env.TZ ${wanted}; write the times in that zone and leave TZ out`,
    );
}

export function launchdFiles(s: Service, table: string, zone?: string): Record<string, string> {
  checkZone(s, zone);
  return {
    [`${s.name}.plist`]: `<?xml version="1.0" encoding="UTF-8"?>
<!-- ${markOf(table)} -->
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
${xml(launchdAgent(s))}
</plist>
`,
  };
}

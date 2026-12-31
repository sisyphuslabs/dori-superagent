import { basename } from "node:path";
import { type Service, ServiceError, servicesFor } from "./table.ts";
import { type Host, lingerWarning, pending, render, written } from "./install.ts";
import { starter } from "./systemd.ts";

type State = { readonly up: boolean; readonly text: string };

/** Whether this program runs in the control group. An update may have started it from a file with a longer name. */
async function runsIn(h: Host, group: string, program: string): Promise<boolean> {
  const r = await h.run(["ps", "-A", "-ww", "-o", "cgroup:512=,args="]);
  if (r.code !== 0) throw new ServiceError(`ps: ${r.err || `exit ${r.code}`}`);
  return r.out.split("\n").some((line) => {
    const [cgroup = "", argv0 = ""] = line.trim().split(/\s+/);
    return cgroup.endsWith(`:${group}`) && basename(argv0).startsWith(program);
  });
}

async function systemdState(h: Host, s: Service): Promise<State> {
  const read = async (unit: string): Promise<Record<string, string>> => {
    const keys =
      "ActiveState,SubState,Result,ExecMainStatus,NRestarts,NextElapseUSecRealtime,LoadState,UnitFileState,MainPID,ControlGroup";
    const r = await h.run(["systemctl", "--user", "show", unit, `--property=${keys}`]);
    // No answer from the supervisor is no word about the service.
    if (r.code !== 0) throw new ServiceError(`systemctl --user show ${unit}: ${r.err || `exit ${r.code}`}`);
    return Object.fromEntries(r.out.split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
  };
  const main = await read(`${s.name}.service`);
  const first = starter(s) === `${s.name}.service` ? main : await read(starter(s));
  const known =
    main["LoadState"] === "loaded" && first["LoadState"] === "loaded" && first["UnitFileState"] === "enabled";
  const ended = s.when === "login" && main["ActiveState"] === "inactive" && main["Result"] === "success";
  // With handsOver the unit lives while anything in it does, so what a dead program left behind keeps it "active".
  const program = basename(s.run[0] ?? "");
  const handedOver = s.handsOver && known && main["MainPID"] === "0" && first["ActiveState"] === "active";
  const headless = handedOver && !(await runsIn(h, main["ControlGroup"] ?? "", program));
  return {
    up: known && (first["ActiveState"] === "active" || ended) && main["ActiveState"] !== "failed" && !headless,
    text: !known
      ? "not installed"
      : `${headless ? `${program} is gone and only what it started is left, run: systemctl --user restart ${s.name}; ` : ""}${first["ActiveState"]}/${first["SubState"]} result=${main["Result"]} exit=${main["ExecMainStatus"]} restarts=${main["NRestarts"]}${first["NextElapseUSecRealtime"] ? ` next="${first["NextElapseUSecRealtime"]}"` : ""}`,
  };
}

async function launchdState(h: Host, s: Service): Promise<State> {
  const r = await h.run(["launchctl", "print", `gui/${h.uid}/${s.name}`]);
  if (/could not find service/i.test(r.err)) return { up: false, text: "not installed" };
  if (r.code !== 0) throw new ServiceError(`launchctl print ${s.name}: ${r.err || `exit ${r.code}`}`);
  const field = (name: string): string => new RegExp(`^\\t${name} = (.+)$`, "m").exec(r.out)?.[1] ?? "-";
  // A job ended by a signal has this in place of an exit code.
  const signal = field("last terminating signal");
  const exit = signal === "-" ? field("last exit code") : `signal ${signal}`;
  return {
    up: s.when === "always" ? field("state") === "running" : /^(?:0|-|\(never exited\))$/.test(exit),
    text: `${field("state")} exit=${exit} runs=${field("runs")}`,
  };
}

/** One line for each service of the table, then the files here that no longer belong to one. */
export async function status(all: readonly Service[], h: Host): Promise<{ ok: boolean; lines: string[] }> {
  const services = servicesFor(all, h.target === "launchd" ? "darwin" : "linux", h.home);
  const lines: string[] = [];
  let ok = true;
  for (const s of services) {
    const state = h.target === "systemd" ? await systemdState(h, s) : await launchdState(h, s);
    ok &&= state.up;
    lines.push(`${state.up ? "UP" : "DOWN"} ${s.name} ${state.text}`);
  }
  const wanted = Object.keys(render(all, h));
  for (const f of written(h).filter((x) => !wanted.includes(x))) {
    ok = false;
    lines.push(`LEFT ${f}: not in the table; dori service install removes it`);
  }
  if (pending(h).length > 0) {
    ok = false;
    lines.push("UNFINISHED: the last dori service install failed part way; run it again");
  }
  return { ok, lines: [...lines, ...(await lingerWarning(h))] };
}

import type { Exec } from "../exec.ts";
import { spawnExec } from "../exec.ts";
import { Refusal } from "../../refusal.ts";
import { hcRemoteHost } from "../types.ts";
import type {
  AgentIdentity,
  CloseScope,
  CreateSpec,
  DeliverOptions,
  DeliverOutcome,
  Key,
  Probe,
  ReadOptions,
  SessionInfo,
  SessionRef,
  SessionRuntime,
  SubmitResult,
} from "../types.ts";
import { deliver, keys, read, typeIntoShell } from "./deliver.ts";
import { probe } from "./probe.ts";
import { closeRemote, remoteExec } from "./remote.ts";
import { close, create, list, selfRef, start } from "./sessions.ts";

export type HcRuntimeOptions = {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly log?: (line: string) => void;
};

/** herdr-core (`hc`) behind the session runtime interface, one `hc --json` call per step. */
export class HcRuntime implements SessionRuntime {
  readonly kind = "hc";
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly log: (line: string) => void;

  constructor(
    private readonly exec: Exec = spawnExec,
    options: HcRuntimeOptions = {},
  ) {
    this.env = options.env ?? process.env;
    this.sleep = options.sleep ?? ((ms) => Bun.sleep(ms));
    this.log = options.log ?? ((line) => void process.stderr.write(`${line}\n`));
  }

  self(): SessionRef | undefined {
    return selfRef(this.env);
  }

  /** hc has no workspaces: a group is only the `dori.group` label value. */
  async createGroup(label: string, _cwd: string): Promise<string> {
    return label;
  }

  create(spec: CreateSpec): Promise<SessionRef> {
    return create(this.exec, spec, this.env["SHELL"] || "sh");
  }

  start(ref: SessionRef, command: string): Promise<void> {
    if (hcRemoteHost(ref.id)) throw new Refusal("Dori does not start processes in a registered remote terminal");
    return start(this.exec, ref.id, command);
  }

  list(filter?: { readonly group?: string; readonly host?: string }): Promise<readonly SessionInfo[]> {
    return list(this.exec, filter?.group, filter?.host);
  }

  probe(ref: SessionRef): Promise<Probe> {
    return probe(remoteExec(this.exec, ref), ref.id);
  }

  read(ref: SessionRef, lines: number, opts?: ReadOptions): Promise<string> {
    return read(remoteExec(this.exec, ref), ref.id, lines, opts?.unwrapped ?? false);
  }

  deliver(ref: SessionRef, text: string, opts?: DeliverOptions): Promise<DeliverOutcome> {
    return deliver(remoteExec(this.exec, ref), ref.id, text, opts);
  }

  /**
   * Always `changed`, touching nothing: hc's send pastes and presses Enter in one step, so it never leaves typed text
   * waiting for an Enter. A `typed` entry can only come from another runtime (a migrated record), and pressing Enter
   * here would submit whatever a person has in this input instead (#108).
   */
  async submitTyped(_ref: SessionRef, _into: AgentIdentity): Promise<SubmitResult> {
    return "changed";
  }

  typeIntoShell(ref: SessionRef, text: string): Promise<boolean> {
    if (hcRemoteHost(ref.id)) throw new Refusal("--to-shell is not supported for remote terminals");
    return typeIntoShell(this.exec, ref.id, text);
  }

  keys(ref: SessionRef, names: readonly Key[]): Promise<void> {
    if (hcRemoteHost(ref.id)) throw new Refusal("raw keys are not supported for remote terminals");
    return keys(this.exec, ref.id, names);
  }

  /** Kill then remove; hc has no container, so the scope does not change anything. */
  close(ref: SessionRef, _scope?: CloseScope): Promise<void> {
    if (hcRemoteHost(ref.id)) return closeRemote(this.exec, ref);
    return close(this.exec, ref.id, this.sleep, this.log);
  }
}

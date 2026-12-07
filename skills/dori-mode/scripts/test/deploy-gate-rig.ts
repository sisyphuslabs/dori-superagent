/** A fake live checkout and services for the deploy gate tests. */
import { type DeployDeps, deploy } from "../src/deploy-gate.ts";
import type { TellLine } from "../src/deploy-tell.ts";
import type { EvalResult } from "../src/live-eval.ts";
import type { Ran } from "../src/run.ts";

export const OLD = "a".repeat(40);
export const NEW = "b".repeat(40);
const ok = (out = ""): Ran => ({ code: 0, out, err: "" });

export type RigOptions = {
  tip?: string;
  ff?: Ran;
  results?: EvalResult[];
  stuck?: string[];
  movedTo?: string;
  blocked?: string;
  branch?: string;
  dirty?: string;
  locked?: boolean;
  dirtyAfterMerge?: string;
  ahead?: boolean;
  installFails?: string;
  changed?: string[];
  sameTree?: boolean;
};

export const rig = (o: RigOptions = {}) => {
  let head = OLD;
  let merged = false;
  const git: string[][] = [];
  const told: string[] = [];
  const outcomes: { outcome: string; to: string }[] = [];
  const state = new Map<string, string>(o.blocked ? [["deploy-blocked", o.blocked]] : []);
  let restarts = 0;
  const deps: DeployDeps = {
    git: async (args) => {
      git.push([...args]);
      if (args[0] === "rev-parse" && args[1] === "--abbrev-ref") return ok(o.branch ?? "main");
      if (args[0] === "diff" && args[1] === "--quiet") return o.sameTree ? ok() : { code: 1, out: "", err: "" };
      if (args[0] === "diff") return ok((o.changed ?? []).join("\n"));
      if (args[0] === "merge-base") return o.ahead ? { code: 1, out: "", err: "" } : ok();
      if (args[0] === "status") return ok(merged && o.dirtyAfterMerge ? o.dirtyAfterMerge : (o.dirty ?? ""));
      if (args[0] === "rev-parse") return ok(args[1] === "HEAD" ? head : (o.tip ?? NEW));
      if (args[0] === "merge") {
        if (o.ff && o.ff.code !== 0) return o.ff;
        head = o.tip ?? NEW;
        merged = true;
        if (o.movedTo) head = o.movedTo;
        return ok();
      }
      if (args[0] === "reset") head = args[2] ?? head;
      return ok();
    },
    restart: async () => {
      restarts++;
      return o.stuck ?? [];
    },
    settle: async () => undefined,
    evaluate: async () => o.results ?? [{ name: "도리톡", status: "pass", detail: "ok", ms: 1000 }],
    tell: async (t: TellLine) => void (told.push(t.text), outcomes.push({ outcome: t.outcome, to: t.to })),
    state: { read: (n) => state.get(n), write: (n, v) => void state.set(n, v) },
    lock: () => (o.locked ? undefined : () => undefined),
    install: async () => o.installFails,
    pause: async () => undefined,
  };
  const setHead = (h: string): void => {
    head = h;
  };
  return { deps, git, told, outcomes, state, head: () => head, setHead, restarts: () => restarts };
};

export const go = (r: ReturnType<typeof rig>, force = false, evaluate = true) =>
  deploy(r.deps, { remote: "mine", branch: "main", force, evaluate });

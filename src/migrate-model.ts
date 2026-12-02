import type { Probe } from "./runtime/types.ts";

const VALUE_FLAGS: ReadonlySet<string> = new Set([
  "--append-system-prompt",
  "--system-prompt",
  "--session",
  "--config",
  "--profile",
  "--provider",
  "--agent",
]);

export type ModelArg = { readonly value?: string; readonly why: string };

const flagValue = (argv: readonly string[], i: number): string | undefined => {
  const v = argv[i + 1];
  return v === undefined || v === "" || v.startsWith("-") ? undefined : v;
};

/** The effective `--model` until `--` in the syntax this harness launches; aliases and `--model=` are refused. */
export function modelBeforePrompt(argv: readonly string[]): ModelArg {
  let value: string | undefined;
  let thinking: string | undefined;
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === undefined) break;
    if (a === "--") break;
    if (a === "--model") {
      const v = flagValue(argv, i);
      if (v === undefined) return { why: "--model without a value" };
      if (value !== undefined && value !== v) return { why: "conflicting --model" };
      value = v;
      i++;
      continue;
    }
    if (a === "--thinking") {
      const v = flagValue(argv, i);
      if (v === undefined) return { why: "--thinking without a value" };
      if (thinking !== undefined) return { why: thinking === v ? "repeated --thinking" : "conflicting --thinking" };
      thinking = v;
      i++;
      continue;
    }
    if (a.startsWith("--")) {
      if (VALUE_FLAGS.has(a)) {
        if (flagValue(argv, i) === undefined) return { why: `${a} without a value` };
        i++;
        continue;
      }
      return { why: "unknown option" };
    }
    if (a.startsWith("-")) return { why: "unsupported option" };
  }
  if (value !== undefined && thinking !== undefined && value.includes(":")) {
    if (value.split(":").pop() !== thinking) return { why: "conflicting --thinking" };
  }
  return value === undefined ? { why: "no --model before the prompt" } : { value, why: "" };
}

export type AgentModel = ModelArg;

const base = (value: string): string => (value.split("/").pop() ?? value).toLowerCase().replace(/\.exe$/, "");

/**
 * The effective model of the one foreground process whose executable is exactly the reported agent. The argv must have
 * preserved boundaries and the runtime must have reported the agent itself; a helper, a dotted executable, a
 * foreground-name fallback, multiple candidates, a non-exact argv, or an unprovable model are all unknown.
 */
export function agentModel(probe: Probe): AgentModel {
  const agent = probe.agent;
  if (agent === undefined) return { why: "agent unknown" };
  if (probe.agentReported !== true) return { why: "agent not reported" };
  if (probe.foregroundExact !== true) return { why: "foreground argv not exact" };
  const want = agent.toLowerCase();
  const named = (probe.foreground ?? []).filter((p) => base(p.name) === want && base(p.argv[0] ?? p.name) === want);
  if (named.length === 0) return { why: "agent process not found" };
  if (named.length > 1) return { why: "agent process ambiguous" };
  return modelBeforePrompt(named[0]!.argv);
}

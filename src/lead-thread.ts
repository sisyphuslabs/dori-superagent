import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { Deps } from "./harness.ts";
import { refText, sameSession } from "./refs.ts";
import type { ExecResult } from "./runtime/exec.ts";
import { parseRef, type DeliverOutcome, type Probe, type SessionRef } from "./runtime/types.ts";

type Binding = { readonly pane: string; readonly pgid: number; readonly thread: string; readonly cwd: string };
export const THREAD_BYTES = 32768;
const file = (d: Deps) => join(d.store.root, "lead-thread.json");
const isOmo = (p: Probe) => p.agent === "omo" || p.app === "omo";
const validId = (id: string) => parseRef(`omo-host:${id}`) !== undefined;

function readBinding(d: Deps): Binding | undefined {
  try {
    const b = JSON.parse(readFileSync(file(d), "utf8"));
    if (
      typeof b?.pane === "string" &&
      Number.isSafeInteger(b.pgid) &&
      b.pgid > 0 &&
      typeof b.thread === "string" &&
      validId(b.thread) &&
      typeof b.cwd === "string" &&
      isAbsolute(b.cwd)
    )
      return b;
  } catch (e) {
    if (!(e instanceof SyntaxError || (e instanceof Error && "code" in e && e.code === "ENOENT"))) throw e;
  }
  return undefined;
}

/** Only the lead's own shell tool knows its durable ID. Never infer one from a title or a shared project path. */
export async function bindLead(d: Deps, env: Readonly<Record<string, string | undefined>>): Promise<void> {
  const thread = env["PI_SESSION_ID"];
  const cwd = env["PI_SESSION_CWD"];
  if (!thread || !validId(thread) || !cwd || !isAbsolute(cwd) || env["DORI_LANE"]) return;
  const self = d.runtimes.selfAny(env);
  if (!self || self.runtime === "omo-host") return;
  const lead = d.store.roles().lead;
  if (!lead || !sameSession(self, lead)) return;
  const p = await d.runtimes.for(lead).probe(lead);
  if (!isOmo(p) || p.shellInFront || !p.pgid) return;
  const binding: Binding = { pane: refText(lead), pgid: p.pgid, thread, cwd };
  const previous = readBinding(d);
  if (previous?.pane === binding.pane && previous.pgid === p.pgid && previous.thread === thread && previous.cwd === cwd)
    return;
  const tmp = `${file(d)}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(binding), { mode: 0o600 });
  renameSync(tmp, file(d));
}

/** undefined: ordinary delivery. null: protected lead, but not safe to address yet. */
export function leadThread(d: Deps, ref: SessionRef, p: Probe): Binding | null | undefined {
  const lead = d.store.roles().lead;
  if (!lead || !sameSession(lead, ref) || ref.runtime === "omo-host") return undefined;
  const binding = readBinding(d);
  if (binding?.pane !== refText(ref)) return isOmo(p) ? null : undefined;
  if (!isOmo(p) || p.shellInFront || !p.pgid || p.pgid !== binding.pgid) return null;
  return binding;
}

/** A follow-up goes through the TUI control channel even if a new turn won the race with our idle probe. */
export async function deliverThread(d: Deps, target: Binding, body: string): Promise<DeliverOutcome> {
  if (Buffer.byteLength(body) > THREAD_BYTES) {
    const detail = "report exceeds the OmO thread limit; send a shorter report and ack this held entry";
    return { kind: "ambiguous", detail, failure: detail };
  }
  const argv = ["thread", "send", target.thread, "--mode", "follow_up", "--json", "--", body];
  const failure = "omo thread send returned no matching delivery receipt";
  const ambiguous = { kind: "ambiguous", detail: failure, failure } as const;
  let result: ExecResult;
  try {
    result = await d.exec("omo", argv, { cwd: target.cwd });
  } catch (e) {
    if (e instanceof Error && "code" in e && e.code === "ENOENT") return { kind: "not-ready", status: "unknown" };
    return ambiguous;
  }
  let reply: unknown;
  try {
    reply = JSON.parse(result.stdout);
  } catch (e) {
    if (e instanceof SyntaxError) return ambiguous;
    throw e;
  }
  if (!reply || typeof reply !== "object" || !("kind" in reply)) return ambiguous;
  if (reply.kind === "error" && "error" in reply) {
    const error = reply.error;
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      (error.code === "not_found" || error.code === "host_unavailable" || error.code === "invalid_arguments")
    )
      return { kind: "not-ready", status: "unknown" };
  }
  if (
    result.code === 0 &&
    reply.kind === "ok" &&
    "thread" in reply &&
    reply.thread === target.thread &&
    "delivery_id" in reply &&
    typeof reply.delivery_id === "string" &&
    reply.delivery_id
  )
    return { kind: "delivered" };
  return ambiguous;
}

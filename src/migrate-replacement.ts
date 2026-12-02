import type { Deps } from "./harness.ts";
import { POLL_MS, type MigrateOpts } from "./migrate-capture.ts";
import { agentModel } from "./migrate-model.ts";
import type { Probe, SessionRef } from "./runtime/types.ts";
import type { Role } from "./store-types.ts";

const LOOP_VERIFY_MS = 10_000;

export type ReplacementCheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly why: string; readonly unknown: boolean };

const notFound = (e: unknown): boolean =>
  typeof e === "object" && e !== null && (e as { kind?: string }).kind === "not_found";

const probeOf = async (d: Deps, ref: SessionRef): Promise<Probe | { readonly status: "gone" } | undefined> => {
  try {
    return await d.runtimes.for(ref).probe(ref);
  } catch (e) {
    return notFound(e) ? { status: "gone" } : undefined;
  }
};

const MISSING = new Set([
  "agent unknown",
  "agent not reported",
  "foreground argv not exact",
  "agent process not found",
  "agent process ambiguous",
]);

export const modelEvidenceMissing = (model: { readonly value?: string; readonly why: string }): boolean =>
  model.value === undefined && MISSING.has(model.why);

/** A switched journal is only closed over a live replacement; a dead or stuck one leaves the source as the lead. */
export async function replacementWhy(
  d: Deps,
  ref: SessionRef,
  required: string | undefined,
): Promise<ReplacementCheck> {
  const probe = await probeOf(d, ref);
  if (probe === undefined) return { ok: false, unknown: true, why: "replacement health is unknown" };
  if (probe.status === "gone" || probe.status === "shell")
    return { ok: false, unknown: false, why: "replacement is gone" };
  if (probe.status !== "idle" && probe.status !== "working" && probe.status !== "blocked")
    return { ok: false, unknown: false, why: `replacement is ${probe.status}` };
  if (required !== undefined) {
    const model = agentModel(probe);
    if (model.value === undefined && modelEvidenceMissing(model))
      return { ok: false, unknown: true, why: `model evidence is missing (${model.why})` };
    if (model.value !== required)
      return {
        ok: false,
        unknown: false,
        why: `model ${required} is not the replacement's effective --model (${model.why || "mismatch"})`,
      };
  }
  return { ok: true };
}

/** Loops are plain processes: allow a bounded startup window, then require the expected loop argv in the foreground. */
export async function loopReplacementWhy(
  d: Deps,
  ref: SessionRef,
  role: Role,
  opts: MigrateOpts,
): Promise<ReplacementCheck> {
  const expected = role === "duty-loop" ? "duty" : "loop";
  const deadline = d.now() + LOOP_VERIFY_MS;
  for (;;) {
    const probe = await probeOf(d, ref);
    if (probe === undefined) {
      if (d.now() >= deadline) return { ok: false, unknown: true, why: "replacement health is unknown" };
    } else if (probe.status === "gone") {
      return { ok: false, unknown: false, why: "replacement is gone" };
    } else if (probe.foreground === undefined) {
      if (d.now() >= deadline) return { ok: false, unknown: true, why: "replacement foreground is unknown" };
    } else if ((probe.foreground ?? []).some((p) => p.argv.includes(expected))) {
      return { ok: true };
    } else if (d.now() >= deadline) {
      return { ok: false, unknown: false, why: "replacement loop is not running" };
    }
    await opts.sleep(POLL_MS);
  }
}

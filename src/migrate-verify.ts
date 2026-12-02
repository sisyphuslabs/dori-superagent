import type { Deps } from "./harness.ts";
import { POLL_MS, type MigrateOpts } from "./migrate-capture.ts";
import { agentModel } from "./migrate-model.ts";
import { modelEvidenceMissing } from "./migrate-replacement.ts";
import type { Probe, SessionRef } from "./runtime/types.ts";

export const VERIFY_MS = 3 * 60_000;

export type VerifyCheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly why: string; readonly unknown: boolean };

/** The new session reaches idle or working within VERIFY_MS; a required model must match its effective --model.
 * Missing evidence is inconclusive and keeps the journal and both sessions. */
export async function verify(d: Deps, ref: SessionRef, opts: MigrateOpts): Promise<VerifyCheck> {
  const rt = d.runtimes.for(ref);
  const deadline = d.now() + VERIFY_MS;
  for (;;) {
    let probe: Probe | undefined;
    try {
      probe = await rt.probe(ref);
    } catch {
      probe = undefined;
    }
    if (probe !== undefined) {
      const model = agentModel(probe);
      if (probe.status === "idle" || probe.status === "working") {
        if (opts.requireModel === undefined || model.value === opts.requireModel) return { ok: true };
      }
      if (d.now() >= deadline) {
        if (opts.requireModel !== undefined && (probe.status === "idle" || probe.status === "working")) {
          if (model.value === opts.requireModel) return { ok: true };
          if (modelEvidenceMissing(model))
            return { ok: false, unknown: true, why: `model evidence is missing (${model.why})` };
          return {
            ok: false,
            unknown: false,
            why: `model ${opts.requireModel} is not the replacement's effective --model (${model.why || "mismatch"})`,
          };
        }
        return { ok: false, unknown: false, why: `never reached idle or working within 3 min (last: ${probe.status})` };
      }
    } else if (d.now() >= deadline) {
      return { ok: false, unknown: true, why: "probe failed for 3 min" };
    }
    await opts.sleep(POLL_MS);
  }
}

import type { SessionRef } from "../../../../src/runtime/types.ts";
import type { FlowDeps } from "./done-flow.ts";
import type { Lane } from "./registry.ts";
import { runtimesOf } from "./run.ts";
import { sendVerified } from "./sessions.ts";

// Use the persisted form: a sweep may have cleared optional fields by setting them to undefined.
const current = async (deps: FlowDeps, snapshot: Lane) =>
  JSON.stringify(await deps.registry.read(snapshot.key)) === JSON.stringify(snapshot);

export async function nudge(deps: FlowDeps, lane: Lane, ref: SessionRef, silentMin: number, now: number) {
  if (!(await current(deps, lane))) return;
  // Reserve the silence before crossing into the runtime. A restart cannot infer a failed send.
  const pending: Lane = { ...lane, lastNudgeAt: now, lastNudgeDelivery: "unconfirmed" };
  await deps.registry.write(pending);
  const delivery = await sendVerified(
    runtimesOf(deps),
    deps.clock,
    ref,
    `[LEAD] your work thread has had no update for ${silentMin} min. Post a 1-2 sentence progress line (done since last, next) and keep its status true.`,
  );
  // Verification can take several seconds. Do not restore an old snapshot over an observed close or reply.
  if (!(await current(deps, pending))) return { delivery, lane: null };
  const updated = { ...pending, lastNudgeDelivery: delivery };
  if (delivery !== "unconfirmed") await deps.registry.write(updated);
  return { delivery, lane: updated };
}

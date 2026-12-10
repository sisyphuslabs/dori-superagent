import { existsSync, readFileSync, writeFileSync } from "node:fs";
import type { Deps } from "./harness.ts";
import { refText } from "./refs.ts";
import { Refusal } from "./refusal.ts";
import type { SessionRef } from "./runtime/types.ts";
import type { QueuedMessage } from "./store-types.ts";
import { resolveTarget } from "./target.ts";

/**
 * The batch last delivered to a session and the runtime's number of the turn it started (DeliverOutcome.turn), kept
 * beside its inbox as `<inbox>.turn`. Every delivery rewrites it, so it always names the latest one: a message from an
 * earlier delivery can never match the turn running now. Written and read only under the session's inbox lock.
 */
type LastDelivery = { at: number; turn?: number; batch: QueuedMessage[] };

const turnPath = (d: Deps, ref: SessionRef): string => `${d.store.inboxPath(ref)}.turn`;

export function recordTurn(d: Deps, ref: SessionRef, batch: readonly QueuedMessage[], turn: number | undefined): void {
  const last: LastDelivery = { at: d.now(), ...(turn === undefined ? {} : { turn }), batch: [...batch] };
  writeFileSync(turnPath(d, ref), `${JSON.stringify(last)}\n`);
}

const readTurn = (d: Deps, ref: SessionRef): LastDelivery | undefined =>
  existsSync(turnPath(d, ref)) ? (JSON.parse(readFileSync(turnPath(d, ref), "utf8")) as LastDelivery) : undefined;

export type InterruptOutcome = { result: "INTERRUPTED" | "NOT_CURRENT" | "QUEUED"; paneId: string; why: string };

/**
 * `dori interrupt <target> --if-turn-from <id>`: presses the stop key only when the session's current turn is the one
 * the delivery carrying message `id` started (same turn number, still working). A message still queued is taken out
 * and never delivered; anything else touches nothing. Other messages delivered in the same batch were stopped with it,
 * so they are queued again. Runs under the inbox lock, so no flush can start another turn between the check and the key.
 */
export async function interruptTurnFrom(d: Deps, target: string, id: string): Promise<InterruptOutcome> {
  const named = resolveTarget(d, target);
  const ref = d.store.forwardOf(named) ?? named;
  const paneId = refText(ref);
  const release = d.store.lockInbox(ref, d.now());
  if (!release) throw new Refusal(`the inbox of ${paneId} is being flushed right now; try again`);
  const not = (why: string): InterruptOutcome => ({ result: "NOT_CURRENT", paneId, why });
  try {
    d.store.mergeForwarded(ref);
    const msgs = d.store.queued(ref);
    const waiting = (m: QueuedMessage) => m.id === id && m.attempt === undefined;
    if (msgs.some(waiting)) {
      d.store.saveInbox(
        ref,
        msgs.filter((m) => !waiting(m)),
      );
      return { result: "QUEUED", paneId, why: "it was still in the inbox: taken out, never delivered" };
    }
    const last = readTurn(d, ref);
    if (!last?.batch.some((m) => m.id === id)) return not("the last delivery to it did not carry this message");
    if (last.turn === undefined) return not("its runtime did not say which turn that delivery started");
    const rt = d.runtimes.for(ref);
    const now = await rt.probe(ref);
    if (now.status !== "working" || now.turn !== last.turn)
      return not(`the turn it started is over (now ${now.status}, turn ${now.turn ?? "unknown"})`);
    await rt.keys(ref, ["escape"]);
    const others = last.batch.filter((m) => m.id !== id);
    if (others.length === 0) return { result: "INTERRUPTED", paneId, why: `turn ${last.turn} stopped` };
    d.store.saveInbox(ref, [...others, ...d.store.queued(ref)]);
    recordTurn(
      d,
      ref,
      last.batch.filter((m) => m.id === id),
      last.turn,
    );
    return {
      result: "INTERRUPTED",
      paneId,
      why: `turn ${last.turn} stopped; ${others.length} other message(s) of its batch queued again`,
    };
  } finally {
    release();
  }
}

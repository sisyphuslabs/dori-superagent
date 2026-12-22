// The hourly loop's audit pass: open lanes whose session is gone, READY lanes left open, lanes silent for hours.
import { DEFAULT_CONCURRENCY, mapConcurrent } from "./concurrency.ts";
import type { Deps } from "./harness.ts";
import { refText } from "./refs.ts";
import type { AgentStatus } from "./runtime/types.ts";
import type { Lane, LoopRun } from "./store-types.ts";

export const HOUR = 3_600_000;
const STALE_HOURS = 3;
const READY_HOURS = 2;

const hours = (ms: number): number => Math.floor(ms / HOUR);

/** The last time the lane itself said something (start or report). Pane polling by the duty loop does not count. */
const lastReport = (lane: Lane): number =>
  Math.max(lane.createdAt, ...lane.log.filter((e) => e.kind === "start" || e.kind === "report").map((e) => e.at));

export async function audit(d: Deps, run: LoopRun): Promise<void> {
  const now = d.now();
  const open = d.store
    .lanes()
    .filter((lane) => lane.status === "working" || lane.status === "waiting" || lane.status === "ready");
  const findings = await mapConcurrent(open, DEFAULT_CONCURRENCY, async (lane): Promise<string | undefined> => {
    let st: AgentStatus;
    try {
      st = (await d.runtimes.for(lane.sessionRef).probe(lane.sessionRef)).status;
    } catch (e) {
      return `${lane.sessionRef.runtime}: ${lane.key}: ${e instanceof Error ? e.message : String(e)}`;
    }
    if (st === "gone") {
      return `${lane.key} pane ${refText(lane.sessionRef)} is gone`;
    }
    if (lane.status === "ready") {
      const age = now - (lane.final?.at ?? lane.lastActivityAt);
      if (age >= READY_HOURS * HOUR) return `${lane.key} READY ${hours(age)}h ago, not closed: dori done ${lane.key}`;
      return undefined;
    }
    if (now - lastReport(lane) >= STALE_HOURS * HOUR) {
      const age = hours(now - lastReport(lane));
      return lane.status === "waiting"
        ? `${lane.key} waiting ${age}h on: ${lane.log.at(-1)?.text.slice(0, 80) ?? "?"}`
        : `${lane.key} working, no report for ${age}h`;
    }
    return undefined;
  });
  for (const finding of findings) {
    if (finding !== undefined) run.findings.push(finding);
  }
}

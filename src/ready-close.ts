// A READY lane holds a loop slot until someone runs `dori done`. The lead is told once; a reboot, a new lead session or
// a model that skips the step leaves the lane open and the loop starts nothing (2026-11-29, hunt-bun-49665).
// A lane with no PR in its evidence has nothing left for the lead to merge, so after READY_CLOSE_HOURS the watchdog
// closes it the way the lead would. A lane with a PR stays for the lead's review and merge.
import type { Deps } from "./harness.ts";
import { chatLanes } from "./harness.ts";
import { tellLead } from "./inbox.ts";
import { done } from "./lanes.ts";

export const READY_CLOSE_HOURS = 2;
const PR_RE = /github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/;

export type ReadyCloseEvent = { readonly key: string; readonly action: "closed" | "failed"; readonly detail?: string };

export async function readyClosePass(d: Deps): Promise<ReadyCloseEvent[]> {
  const now = d.now();
  const chat = chatLanes(d.store.root);
  const events: ReadyCloseEvent[] = [];
  for (const lane of d.store.lanes()) {
    if (lane.status !== "ready" || chat.includes(lane.key)) continue;
    if (lane.final?.evidence.some((e) => PR_RE.test(e))) continue;
    const hours = (now - (lane.final?.at ?? lane.lastActivityAt)) / 3_600_000;
    if (hours < READY_CLOSE_HOURS) continue;
    try {
      await done(d, lane.key, "watchdog");
      await tellLead(
        d,
        `[WATCHDOG] ${lane.key} READY ${Math.floor(hours)}시간 지나 자동으로 닫음(PR 없음). 결과는 레인 기록에 그대로 있음.`,
        "watchdog",
      );
      events.push({ key: lane.key, action: "closed" });
    } catch (e) {
      events.push({ key: lane.key, action: "failed", detail: e instanceof Error ? e.message : String(e) });
    }
  }
  return events;
}

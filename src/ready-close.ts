// A READY lane holds a loop slot until someone runs `dori done`. The lead is told once; a reboot, a new lead session or
// a model that skips the step leaves the lane open and the loop starts nothing (2026-11-29, hunt-bun-49665).
// A lane with no PR in its evidence has nothing left for the lead to merge, so after READY_CLOSE_HOURS the watchdog
// closes it the way the lead would. A lane with a PR stays for the lead's review and merge, until every PR in its
// evidence is merged or closed: then nothing is left for the lead either (fix-self-20261201, 2026-12-03).
import type { Deps } from "./harness.ts";
import { chatLanes } from "./harness.ts";
import { tellLead } from "./inbox.ts";
import { done } from "./lanes.ts";
import { ghState } from "./loop.ts";
import { PaneBusy } from "./refusal.ts";

export const READY_CLOSE_HOURS = 2;
const PR_RE = /github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/;

/** True when every PR is merged or closed; false while one is open or cannot be read. */
const prsSettled = async (d: Deps, prs: readonly RegExpExecArray[]): Promise<boolean> => {
  for (const [, repo, n] of prs) {
    const st = await ghState(d, "pr", String(repo), String(n)).catch(() => "UNKNOWN");
    if (st !== "MERGED" && st !== "CLOSED") return false;
  }
  return true;
};

// A pane still finishing its own turn cannot be closed yet. That is a wait for the next pass, not a failure: a failed
// close is logged as `READY_CLOSE <key> failed: …`, which the incident scanner counted as a fault on every pass until
// the lane's turn ended (2026-12-04, incident-83abd865). A blocked or error pane is not deferred: it never moves on its
// own, so that close keeps failing until a person looks at it. A deferral is logged as `waiting`, which the scanner's
// FAULT words (failed, error, refused …) do not match, so an ordinary turn never reaches the incident feed.
export type ReadyCloseEvent = {
  readonly key: string;
  readonly action: "closed" | "deferred" | "failed";
  readonly detail?: string;
};

export const readyCloseLine = (e: ReadyCloseEvent): string =>
  `READY_CLOSE ${e.key} ${e.action === "deferred" ? "waiting" : e.action}${e.detail ? `: ${e.detail}` : ""}`;

export async function readyClosePass(d: Deps): Promise<ReadyCloseEvent[]> {
  const now = d.now();
  const chat = chatLanes(d.store.root);
  const events: ReadyCloseEvent[] = [];
  for (const lane of d.store.lanes()) {
    if (lane.status !== "ready" || chat.includes(lane.key)) continue;
    const prs = (lane.final?.evidence ?? []).flatMap((e) => {
      const m = PR_RE.exec(e);
      return m ? [m] : [];
    });
    const hours = (now - (lane.final?.at ?? lane.lastActivityAt)) / 3_600_000;
    if (prs.length ? !(await prsSettled(d, prs)) : hours < READY_CLOSE_HOURS) continue;
    try {
      await done(d, lane.key, "watchdog");
      await tellLead(
        d,
        prs.length
          ? `[WATCHDOG] ${lane.key} PR이 합쳐지거나 닫혀서 자동으로 닫음. 결과는 레인 기록에 그대로 있음.`
          : `[WATCHDOG] ${lane.key} READY ${Math.floor(hours)}시간 지나 자동으로 닫음(PR 없음). 결과는 레인 기록에 그대로 있음.`,
        "watchdog",
      );
      events.push({ key: lane.key, action: "closed" });
    } catch (e) {
      if (e instanceof PaneBusy) events.push({ key: lane.key, action: "deferred", detail: e.message });
      else events.push({ key: lane.key, action: "failed", detail: e instanceof Error ? e.message : String(e) });
    }
  }
  return events;
}

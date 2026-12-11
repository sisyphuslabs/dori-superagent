/**
 * Pressing one accessibility element even when AXPress will not take: the AX actions are tried in order until one
 * lands (AXPress, AXOpen, AXConfirm, AXPick), and when none lands on the reading the ref came from, the app window is
 * read again and the same control found by name (Finder rebuilds its sidebar tree: 2026-12-11). A refused action
 * (-25206 kAXErrorCannotComplete, a stale -25202) did nothing and may be followed by the next; one the engine says may
 * have landed (`delivery_uncertain`, `unknown`) stops the ladder, since a second action could toggle what the first
 * toggled. Waiting is the caller's: these functions never sleep.
 */
import type { Engine, Reply } from "./mac-engine.ts";

export type Press = { readonly reply: Reply; readonly action: string };

const AX_ACTIONS = ["AXPress", "AXOpen", "AXConfirm", "AXPick"] as const;
const READINGS = 3;

export const notDone = (r: Reply): boolean => {
  if (!r.error) return false;
  const d = r.error.data as { code?: string; disposition?: { delivery?: string } } | undefined;
  if (d?.disposition?.delivery && d.disposition.delivery !== "not_delivered") return false;
  if (d?.code === "StopPathUnavailable") return false;
  return /-2520[26]\b|kAXError|AXError/i.test(`${r.error.message} ${JSON.stringify(d ?? {})}`);
};

export const SETTLE_MS = 1_200;

const snapshotOf = async (e: Engine, target: string): Promise<string> =>
  ((await e.call("ax.snapshot", { target, opts: { all: true, maxNodes: 3000 } })).result as { text?: string })?.text ??
  "";

export const pressRef = async (
  e: Engine,
  start: string,
  windowId: string,
  settle: () => Promise<void>,
  pressBy?: (snapshot: string) => string | undefined,
): Promise<Press> => {
  let ref = start;
  let snapshot = await snapshotOf(e, windowId);
  let tried = 0;
  let readings = 1;
  for (;;) {
    const action = AX_ACTIONS[tried] ?? AX_ACTIONS[0];
    const r = await e.call("ax.perform", { ref, action });
    if (!r.error) {
      if (action === "AXOpen" || (r.result as { openedSurfaces?: unknown[] } | null)?.openedSurfaces?.length)
        await settle();
      return { reply: r, action };
    }
    tried++;
    if (notDone(r) && tried < AX_ACTIONS.length) continue;
    if (notDone(r) && pressBy && readings < READINGS) {
      snapshot = await snapshotOf(e, windowId);
      const again = pressBy(snapshot);
      if (again) {
        ref = again;
        tried = 0;
        readings++;
        continue;
      }
    }
    return { reply: r, action };
  }
};

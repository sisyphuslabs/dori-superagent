/** The first word a reopened lane gets with the command that opens it, and which lanes get none. */
import { join, resolve } from "node:path";

import { goalPaused } from "./goal-record.ts";
import { type Lane, statusOf } from "./registry.ts";
import { ReportError, Reports } from "./reports.ts";

/** Why a lane is not told to go on: it waits for an answer, or was told to stop. A reached ceiling is a blocker report. */
export const waitsFor = (
  { stateDir, sessionsDir }: { readonly stateDir: string; readonly sessionsDir: string },
  lane: Lane,
  cwd: string,
  session: string,
): string | undefined => {
  const status = statusOf(lane);
  if (status !== "working" && status !== "not-done") return `it is ${status}`;
  if (goalPaused(sessionsDir, cwd, session)) return "its goal is paused";
  let progress: ReturnType<Reports["read"]>;
  try {
    progress = new Reports(stateDir).read(lane.key);
  } catch (e) {
    // Its old pane may be closed already: a line that a power cut tore must not keep the lane down.
    if (e instanceof ReportError) return "its reports cannot be read";
    throw e;
  }
  if (!progress || progress.state === "running" || progress.state === "stalled") return undefined;
  // A refused claim is the answer to a done report.
  if (progress.state === "done" && status === "not-done") return undefined;
  return `its last report is ${progress.lastReport?.kind ?? progress.state}`;
};

/**
 * omo sends it by itself once the session is open. The engine holds a turn that was cut off until someone speaks, so
 * without it such a lane stays idle with its monitors running.
 */
export const firstWord = ({ stateDir }: { readonly stateDir: string }, lane: Lane): string =>
  [
    "[LEAD] This machine or your terminal went down, and your session was reopened.",
    // The registry does not know of a pause that was not confirmed, or of a question that was only asked on the screen.
    "If you were told to wait, or you wait for an answer or an approval, keep waiting. Otherwise go on from where you stopped.",
    "Look first whether the command that ran at that moment took effect, and do not do it twice.",
    "If it was a merge, a push or a deploy and you cannot tell, ask before you do it again.",
    "Look also which of your monitors and background jobs still run before you start one again.",
    // Not the reasons themselves: they are free text, and this is typed into a shell.
    ...(statusOf(lane) === "not-done"
      ? [
          `Your done claim was refused: the reasons are under objection in ${join(resolve(stateDir), "lanes", `${lane.key}.json`)}.`,
        ]
      : []),
    "This lifts no hold and approves nothing.",
  ].join(" ");

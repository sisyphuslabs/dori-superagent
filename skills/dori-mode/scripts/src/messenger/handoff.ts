/**
 * Putting room text into the lane's pane: the same for every messenger, since the pane does not know which one it is.
 * A message to answer, or the talk the room had while Dori was not listening, which the lane reads and does not answer.
 */
import type { SessionRef } from "../../../../../src/runtime/types.ts";
import type { runtimesOf } from "../run.ts";
import { agentStatus, readScreen, sendVerified } from "../sessions.ts";

const clock = { now: () => Date.now(), sleep: (ms: number): Promise<void> => Bun.sleep(ms) };

/** True when the pane's input box already holds unsent text: typing then would append to it, not send. */
export const draftPresent = async (rts: ReturnType<typeof runtimesOf>, ref: SessionRef): Promise<boolean> => {
  let screen: string;
  try {
    screen = await readScreen(rts, ref, 40);
  } catch {
    return true;
  }
  const lines = screen.split("\n").map((line) => line.replace(/\s+$/, ""));
  const at = lines.findLastIndex((line) => line.trimStart().startsWith("❯"));
  if (at < 0) return false;
  const box = lines.slice(at + 1);
  const end = box.findIndex((line) => /^[─━]{10,}/.test(line.trim()));
  return box.slice(0, end < 0 ? box.length : end).some((line) => line.trim() !== "");
};

/** Types one already-built prompt into the pane. False when the pane cannot take it (no agent, or a draft in the box). */
export const handOff = async (
  rts: ReturnType<typeof runtimesOf>,
  ref: SessionRef,
  prompt: string,
): Promise<boolean> => {
  const status = await agentStatus(rts, ref);
  if (status === undefined || status === "shell" || status === "gone") return false;
  if (await draftPresent(rts, ref)) return false;
  return (await sendVerified(rts, clock, ref, prompt)) !== "failed";
};

// Run with npx tla@0.0.24 -frame specs/tla/followup.tla.ts.
// One worklog id. The original timer can wake after a replacement has taken its lease.
// "sending" is durable before any network I/O, even if the sender never gets a receipt.
let phase = "waiting";
let lease = "original";
let live = true;
let due = false;
let replaced = false;
let cancelled = false;
let claims = 0;
let posts = 0;
let stale = false;
let foreign = false;
let receipt = false;

export const losePulse = () => {
  live = false;
};
export const expire = () => {
  due = true;
};
export const replaceWorklog = () => {
  replaced = true;
};

export const rearm = () => {
  if (phase !== "waiting" || live || due || replaced || lease !== "original") return;
  lease = "replacement";
  live = true;
};

export const cancel = () => {
  if (phase !== "waiting") return;
  phase = "cancelled";
  cancelled = true;
};

export const claim = (caller: "original" | "replacement" | "result") => {
  if (phase !== "waiting" || replaced) return;
  if (caller !== "result" && (!due || caller !== lease)) return;
  phase = "sending";
  claims += 1;
  foreign = replaced;
  stale = caller !== "result" && caller !== lease;
};

export const post = () => {
  if (phase !== "sending") return;
  posts += 1;
  phase = "posted";
};

export const interrupt = () => {
  if (phase !== "sending" && phase !== "posted") return;
  phase = "uncertain";
};

export const acknowledge = () => {
  if (phase !== "posted") return;
  receipt = true;
  phase = "sent";
};

export const resolve = () => {
  if (phase !== "uncertain" || replaced) return;
  phase = "reviewed";
};

export const exclusiveDelivery = () => posts <= claims && claims <= 1;
export const respectsCancellation = () => !cancelled || claims === 0;
export const originalDestination = () => !foreign;
export const currentTimer = () => !stale;
export const confirmed = () => phase !== "sent" || (receipt && posts === 1);
export const noReplayAfterInterruption = () =>
  (phase !== "uncertain" && phase !== "reviewed") || (claims === 1 && !receipt);

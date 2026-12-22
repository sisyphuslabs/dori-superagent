// Run with npx tla@0.0.24 -frame specs/tla/lane-notice.tla.ts.
// One caller and one freshness loop, within one period of silence.
// The lane may close while sendVerified is waiting for a status change.
let action = "";
let phase = "idle";
let decision = false;
let attempts = 0;
let saved = "";
let actual = "";
let printed = "";
let closed = false;
let registryClosed = false;

export const start = (op: "claim" | "objection" | "nudge") => {
  if (phase !== "idle" || closed || saved !== "" || (action !== "" && action !== op)) return;
  action = op;
  decision = op !== "nudge";
  if (op === "nudge") saved = "unconfirmed";
  attempts += 1;
  phase = "sending";
};

export const interrupt = () => {
  if (action !== "nudge" || phase !== "sending") return;
  phase = "idle";
};

export const close = () => {
  if (phase === "sending") {
    closed = true;
    registryClosed = true;
  }
};

export const finish = (delivery: "failed" | "unconfirmed" | "delivered") => {
  if (phase !== "sending") return;
  actual = delivery;
  if (action === "nudge") {
    if (!registryClosed) {
      saved = delivery;
      registryClosed = false;
    }
  } else if (delivery !== "delivered") printed = delivery;
  phase = "done";
};

export const visible = () =>
  phase !== "done" ||
  (action === "nudge" ? closed || saved === actual : decision && (actual === "delivered" || printed === actual));
export const once = () => attempts <= 1;
export const closureSurvives = () => !closed || registryClosed;

// Run with npx tla@0.0.24 -frame specs/tla/migrate-checkpoint.tla.ts.
// One migration without --resume. The terminal can change status between delivery and any later probe.
let phase = "hold";
let delivery = "none";
let status = "none";
let held = true;
let journal = true;
let switched = false;

export const ask = (result: "delivered" | "typed" | "ambiguous" | "not-ready" | "no-agent") => {
  if (phase !== "hold") return;
  delivery = result;
  if (result === "no-agent") {
    phase = "ready";
    return;
  }
  if (result !== "delivered") {
    phase = "defer";
    return;
  }
  phase = "poll";
};

export const probe = (s: "idle" | "done" | "working" | "blocked" | "unknown" | "error" | "gone" | "shell") => {
  if (phase !== "poll") return;
  status = s;
  if (s === "working") return;
  if (s === "blocked" || s === "unknown" || s === "error") {
    phase = "defer";
    return;
  }
  phase = "ready";
};

export const timeout = () => {
  if (phase === "poll" && status === "working") phase = "defer";
};

export const finish = () => {
  if (phase !== "ready" && phase !== "defer") return;
  switched = phase === "ready";
  phase = "finished";
  journal = false;
  held = false;
};

export const noUnconfirmedSwap = () => !switched || delivery === "no-agent" || delivery === "delivered";
export const noUnsafeProbe = () =>
  !switched ||
  delivery === "no-agent" ||
  status === "idle" ||
  status === "done" ||
  status === "gone" ||
  status === "shell";
export const holdReleased = () => phase !== "finished" || (!held && !journal);

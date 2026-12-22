// Run with npx tla@0.0.24 -frame specs/tla/inbox-pending.tla.ts.
// One anonymous paste occupies a terminal. Delivery can fall back to typing and Enter.
// A human checks/clears the pane before ack or resend.
let attempt = "typed";
let occupied = true;
let queued = false;
let submittedOld = false;
let delivered = false;

export const enqueue = () => {
  if (!delivered) queued = true;
};
export const flush = () => {
  if (attempt === "typed") {
    attempt = "held";
    return;
  }
  if (!queued || attempt === "held") return;
  queued = false;
  submittedOld = occupied;
  delivered = true;
};
export const directPrompt = () => {
  if (attempt === "typed" || attempt === "held") return;
  submittedOld = occupied;
};
export const resolve = () => {
  if (attempt !== "held") return;
  attempt = "cleared";
  occupied = false;
};

export const noImplicitEnter = () => !submittedOld;
export const noDeliveryBeforeReview = () => !delivered || !occupied;

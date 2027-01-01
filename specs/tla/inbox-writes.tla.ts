// Run with npx tla@0.0.24 -frame specs/tla/inbox-writes.tla.ts.
// Flush and operator actions both compute a replacement from one observed snapshot.
// A producer can enqueue at any point, including after the last read.
let phase = "start";
let delivered = false;
let first = true;
let appended = false;
let tail = false;
let observedTail = false;
let nextTail = false;

export const enqueue = () => {
  if (appended || phase === "writing") return;
  appended = true;
  tail = true;
};

export const snapshot = () => {
  if (phase !== "start") return;
  observedTail = tail;
  phase = "read";
};

export const acquire = () => {
  if (phase !== "read") return;
  phase = "writing";
  nextTail = observedTail || tail;
};

export const publish = () => {
  if (phase !== "writing") return;
  first = false;
  tail = nextTail;
  phase = "done";
  delivered = true;
};

export const interrupt = () => {
  if (phase !== "writing") return;
  phase = "read";
};

export const noLostAppend = () => !appended || tail;
export const completeSnapshot = () => first || (delivered && phase === "done");

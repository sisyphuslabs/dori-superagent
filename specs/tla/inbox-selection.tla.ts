// Run with npx tla@0.0.24 -frame specs/tla/inbox-selection.tla.ts.
// Three entries A,B,C. Removing A moves B to position 1 and C to position 2.
// Model the revision by the fields compared, with no digest collisions. One operator can list again.
let pane = "original";
let queue = "ABC";
let attempt = "first";
let selectedPane = "none";
let selectedQueue = "none";
let selectedAttempt = "none";
let selectedPosition = 0;
let finished = false;
let listedSelector = false;
let applied = false;
let actedOn = "none";

export const list = () => {
  if (finished) return;
  selectedPane = pane;
  selectedQueue = queue;
  selectedAttempt = attempt;
  selectedPosition = queue === "ABC" ? 2 : 1;
};

export const flushFirst = () => {
  if (finished) return;
  queue = "BC";
};
export const retarget = () => {
  if (finished) return;
  pane = "next";
};
export const retry = () => {
  if (finished) return;
  attempt = "second";
};

export const settle = (selector: "listed" | "bare") => {
  if (finished || selectedPosition === 0) return;
  finished = true;
  listedSelector = selector === "listed";
  if (selector === "bare" || selectedPane !== pane || selectedQueue !== queue || selectedAttempt !== attempt) return;
  applied = true;
  if (queue === "ABC") {
    actedOn = selectedPosition === 2 ? "B" : "A";
  } else {
    actedOn = selectedPosition === 1 ? "B" : "C";
  }
};

export const rightMessage = () => !applied || actedOn === "B";
export const sameDelivery = () => !applied || (selectedPane === pane && selectedAttempt === attempt);
export const freshSelectionWorks = () =>
  !finished ||
  !listedSelector ||
  selectedPane !== pane ||
  selectedQueue !== queue ||
  selectedAttempt !== attempt ||
  applied;
export const barePositionsRefused = () => !applied || listedSelector;

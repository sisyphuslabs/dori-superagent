// Run with npx tla@0.0.24 -frame specs/tla/inbox-attempt.tla.ts.
// The first row is held. A second row shares its timestamp, author and full text.
// The two rows differ only by their delivery attempts.
let first = "held";
let second = "new";
let identity = "same";
let inFlight = "none";
let entered = false;
let posts = 0;

export const seed = (recipient: "same" | "absent" | "mixed") => {
  if (inFlight !== "none" || second !== "new" || posts > 0) return;
  second = "typed";
  identity = recipient;
};

export const flush = () => {
  if (inFlight !== "none" || second === "held" || second === "removed") return;
  if (second === "typed" && identity !== "same") {
    second = "held";
    return;
  }
  if (second === "typed") entered = true;
  posts += 1;
  inFlight = second;
};

export const settle = () => {
  if (inFlight === "none") return;
  if (first === inFlight) {
    first = "removed";
  } else if (second === inFlight) {
    second = "removed";
  }
  inFlight = "none";
};

export const keepEarlierAttempt = () => first === "held";
export const onlyIntendedInput = () => !entered || identity === "same";
export const onlyOnce = () => posts <= 1;

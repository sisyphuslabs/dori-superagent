// Run with npx tla@0.0.24 -frame specs/tla/worker-owner.tla.ts.
// One local holder, no expiry policy or PID reuse. An exit may precede reaping
// indefinitely. A paused worker or live thread can still perform work.
let holder = "running";
let observation = "";
let result = "";

export const pause = () => {
  if (holder === "running") holder = "stopped";
};

export const resume = () => {
  if (holder === "stopped") holder = "running";
};

export const finishLeader = () => {
  if (holder === "running") holder = "threads";
};

export const exit = () => {
  if (holder === "running" || holder === "threads") holder = "zombie";
};

export const reap = () => {
  if (holder === "zombie") holder = "gone";
};

export const lookup = (probe: "read" | "unknown") => {
  if (observation !== "") return;
  observation = probe === "read" ? holder : "unknown";
};

export const decide = () => {
  if (observation === "" || result !== "") return;
  result = observation === "gone" || observation === "zombie" ? "free" : "busy";
};

export const noLiveTakeover = () => result !== "free" || holder === "zombie" || holder === "gone";
export const uncertaintyHolds = () => observation !== "unknown" || result !== "free";
export const confirmedExitReleases = () => (observation !== "zombie" && observation !== "gone") || result !== "busy";

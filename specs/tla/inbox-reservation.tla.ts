// Run with npx tla@0.0.24 -frame specs/tla/inbox-reservation.tla.ts.
// A saw a stale marker. B can race with its removal. C can enter the rename/link-back gap.
// The reservation is held through acquisition, the protected operation and marker removal.
let marker = "stale";
let owner = "none";
let observed = false;
let moved = "none";
let activeA = false;
let activeB = false;
let activeC = false;

export const inspect = () => {
  if (observed || marker !== "stale" || owner !== "none") return;
  observed = true;
  owner = "A";
};

export const takeB = () => {
  if (owner !== "none" || marker !== "stale" || activeB) return;
  owner = "B";
  marker = "B";
  activeB = true;
};

export const move = () => {
  if (!observed || moved !== "none" || marker === "none") return;
  moved = marker;
  marker = "none";
};

export const takeC = () => {
  if (owner !== "none" || marker !== "none" || activeC) return;
  owner = "C";
  marker = "C";
  activeC = true;
};

export const publish = () => {
  if (moved !== "stale" || marker !== "none" || owner !== "A") return;
  marker = "A";
  activeA = true;
};

export const exit = (reason: "release" | "crash") => {
  if (owner === "none") return;
  owner = "none";
  activeA = false;
  activeB = false;
  activeC = false;
  observed = false;
  moved = "none";
  if (reason === "crash" && marker !== "none") {
    marker = "stale";
  } else {
    marker = "none";
  }
};

export const markerGone = () => {
  if (!activeA && !activeB && !activeC) return;
  marker = "none";
};

export const exclusive = () => !(activeA && activeB) && !(activeB && activeC) && !(activeA && activeC);
export const reservedWhileActive = () =>
  (!activeA || owner === "A") && (!activeB || owner === "B") && (!activeC || owner === "C");

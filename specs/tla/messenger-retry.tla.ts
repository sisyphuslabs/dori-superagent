// Run with npx tla@0.0.24 -frame specs/tla/messenger-retry.tla.ts.
// One operation. A server error can follow acceptance. A 429 here is an explicit rate-limit refusal.
let state = "ready";
let read = false;
let attempts = 0;
let effects = 0;
let replied = false;
let uncertain = false;

export const begin = (operation: "read" | "post") => {
  if (state !== "ready") return;
  read = operation === "read";
  state = "request";
};

export const request = (response: "ok" | "rate-limit" | "rejected" | "error-before" | "error-after") => {
  if (state !== "request" || attempts >= 5) return;
  attempts += 1;
  if (!read && (response === "ok" || response === "error-after")) effects += 1;
  if (response === "ok") {
    replied = true;
    state = "done";
    return;
  }
  if (response === "rate-limit") {
    state = "backoff";
    return;
  }
  if (response === "rejected") {
    state = "failed";
    return;
  }
  if (!read) {
    state = "failed";
    uncertain = true;
    return;
  }
  state = "backoff";
};

export const retry = () => {
  if (state !== "backoff") return;
  if (attempts === 5) {
    state = "failed";
    return;
  }
  state = "request";
};

export const oneEffect = () => effects <= 1;
export const readOnly = () => !read || effects === 0;
export const bounded = () => attempts <= 5;
export const noFalseReceipt = () => !replied || (state === "done" && !uncertain && (read || effects === 1));

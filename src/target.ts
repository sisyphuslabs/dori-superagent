import type { Deps } from "./harness.ts";
import { Refusal } from "./refusal.ts";
import { hcRemoteHost, parseRef, type SessionRef } from "./runtime/types.ts";
import { RESERVED_KEYS, type Role } from "./store-types.ts";

const ROLES_ALL: readonly Role[] = RESERVED_KEYS;
const isRole = (target: string): target is Role => (ROLES_ALL as readonly string[]).includes(target);

export function registeredTarget(d: Deps, ref: SessionRef, history = false): SessionRef {
  if (ref.runtime !== "hc" || !hcRemoteHost(ref.id)) return ref;
  const lane = d.store.lanes().find((l) => l.sessionRef.runtime === ref.runtime && l.sessionRef.id === ref.id);
  if (!lane?.sessionRef.remote || (!history && (lane.status === "lost" || lane.status === "done")))
    throw new Refusal("remote terminal is not an open registered lane");
  return lane.sessionRef;
}

/**
 * Where a send goes, in this order: a prefixed ref (`herdr:w1:p3`, `hc:t7`), a role, an open lane key, a bare herdr
 * pane id (`w1:p3`). A lane named `t7` is that lane; the hc terminal t7 is `hc:t7`.
 */
export function resolveTarget(d: Deps, target: string, history = false): SessionRef {
  if (target.startsWith("herdr:") || target.startsWith("hc:")) {
    const ref = parseRef(target);
    if (ref) return registeredTarget(d, ref, history);
    throw new Refusal(`${target} is not a session ref (herdr:w1:p3 or hc:t7)`);
  }
  if (isRole(target)) {
    const ref = d.store.roles()[target];
    if (!ref) throw new Refusal(`no ${target} session registered (dori role ${target} <ref>)`);
    return ref;
  }
  const lane = d.store.lane(target);
  if (lane && (lane.status !== "done" || (history && lane.sessionRef.remote)))
    return registeredTarget(d, lane.sessionRef, history);
  const bare = parseRef(target);
  if (bare) return bare;
  throw new Refusal(`unknown target ${target}: not a session ref, role or open lane`);
}

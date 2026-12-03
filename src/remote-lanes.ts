import { statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { need, one, type Args } from "./cli-args.ts";
import type { Deps } from "./harness.ts";
import { Refusal } from "./refusal.ts";
import { refText, sameSession } from "./refs.ts";
import { groupId } from "./runtime/group.ts";
import { isKind } from "./runtime/hc/exec.ts";
import { bindRemote } from "./runtime/hc/remote.ts";
import { HC_REMOTE_HOST, hcRemoteHost, parseRef } from "./runtime/types.ts";
import { KEY_RE, reservedKey } from "./store-types.ts";
import { resolveTarget } from "./target.ts";

/** Register a separately launched root without starting a turn, opening a terminal, or telling any role to work. */
async function register(d: Deps, a: Args): Promise<void> {
  const key = need(a.pos[2], "lane key");
  if (!KEY_RE.test(key) || reservedKey(key)) throw new Refusal("invalid or reserved lane key");
  const ref = parseRef(need(one(a, "ref"), "--ref hc:<host>/<id>"));
  if (ref?.runtime !== "hc" || !hcRemoteHost(ref.id)) throw new Refusal("a host-qualified hc ref is required");
  const brief = resolve(need(one(a, "brief"), "--brief FILE"));
  if (!statSync(brief, { throwIfNoEntry: false })?.isFile()) throw new Refusal("brief must be a local file");
  const cwd = need(one(a, "cwd"), "--cwd DIR");
  if (!isAbsolute(cwd)) throw new Refusal("remote cwd must be absolute");
  const name = need(one(a, "instance"), "--instance NAME");
  const space = need(one(a, "space"), "--space SPACE");
  const source = need(one(a, "source"), "--source original work reference");
  const releaseLane = d.store.lockLane(key, d.now());
  if (!releaseLane) throw new Refusal("lane key is busy");
  try {
    const releaseInbox = d.store.lockInbox(ref, d.now());
    if (!releaseInbox) throw new Refusal("remote terminal inbox is busy");
    try {
      if (d.store.lane(key) || d.store.lanes().some((l) => sameSession(l.sessionRef, ref)))
        throw new Refusal("lane key or remote address is already registered; no binding changed");
      if (d.store.queued(ref).length > 0 || d.store.forwardOf(ref) || d.store.forwardPending(ref))
        throw new Refusal("remote address has prior inbox state; reconcile it before registering");
      const sessionRef = await bindRemote(
        d.exec,
        { ...ref, group: groupId(d.store.root) },
        { lane: key, name, cwd, space },
      ).catch((e: unknown) => {
        if (isKind(e, "not_found", "machine_unknown", "unavailable"))
          throw new Refusal("remote terminal is unavailable; no binding written");
        throw e;
      });
      const at = d.now();
      d.store.saveLane({
        key,
        sessionRef,
        paneId: ref.id,
        tabId: "",
        brief,
        cwd,
        status: "waiting",
        createdAt: at,
        lastActivityAt: at,
        nudges: 0,
        log: [{ at, kind: "start", text: source }],
      });
      console.log(`REGISTERED ${key} ${refText(sessionRef)} waiting`);
    } finally {
      releaseInbox();
    }
  } finally {
    releaseLane();
  }
}

export async function runRemote(d: Deps, a: Args): Promise<number> {
  const [, cmd, target] = a.pos;
  if (cmd === "register") await register(d, a);
  else if (cmd === "list") {
    const host = need(target, "host");
    if (!HC_REMOTE_HOST.test(host)) throw new Refusal("invalid hc host");
    const group = groupId(d.store.root);
    for (const session of await d.runtimes.for({ runtime: "hc", id: "" }).list({ group, host }))
      console.log(`${refText(session.ref)} ${session.status ?? "unknown"} ${session.cwd ?? "-"}`);
  } else if (cmd === "probe") {
    const ref = resolveTarget(d, need(target, "remote lane"));
    if (!ref.remote) throw new Refusal("not a registered remote lane");
    const probe = await d.runtimes.for(ref).probe(ref);
    console.log(`${refText(ref)} ${probe.status}`);
  } else throw new Refusal("remote requires register, list or probe");
  return 0;
}

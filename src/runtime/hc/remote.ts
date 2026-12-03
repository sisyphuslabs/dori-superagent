import { Refusal } from "../../refusal.ts";
import type { Exec } from "../exec.ts";
import { hcRemoteHost, type SessionRef } from "../types.ts";
import { hcCall, isKind } from "./exec.ts";

// A launcher chooses a fresh name for each process, never reusing even a finished terminal's name.
const INSTANCE = /^dori-[0-9a-f]{24}$/;
type Identity = Omit<NonNullable<SessionRef["remote"]>, "created">;

function matches(t: Record<string, unknown>, ref: SessionRef, expect: Identity): boolean {
  const labels = t["labels"];
  return (
    labels !== null &&
    typeof labels === "object" &&
    t["address"] === ref.id &&
    t["name"] === expect.name &&
    t["cwd"] === expect.cwd &&
    t["parent"] === null &&
    Reflect.get(labels, "space") === expect.space &&
    Reflect.get(labels, "dori.group") === ref.group &&
    Reflect.get(labels, "dori.role") === "lane" &&
    Reflect.get(labels, "dori.lane") === expect.lane
  );
}

export async function bindRemote(exec: Exec, ref: SessionRef, expect: Identity): Promise<SessionRef> {
  const host = hcRemoteHost(ref.id);
  if (ref.runtime !== "hc" || host === undefined || !INSTANCE.test(expect.name))
    throw new Refusal("a remote hc terminal and a fresh dori-<24 hex> instance name are required");
  const t = await hcCall(exec, ["get", `${host}/${expect.name}`]);
  const created = t["created_ms"];
  if (
    !matches(t, ref, expect) ||
    t["state"] !== "live" ||
    typeof created !== "number" ||
    !Number.isSafeInteger(created)
  )
    throw new Refusal("remote terminal identity, cwd, Space, root or Dori labels did not match");
  return { ...ref, remote: { ...expect, created } };
}

/** Act by the unique launch name, not the recyclable numeric id. Check the incarnation before every hc operation. */
export function remoteExec(exec: Exec, ref: SessionRef): Exec {
  const host = hcRemoteHost(ref.id);
  if (host === undefined) return exec;
  const identity = ref.remote;
  if (!identity || !INSTANCE.test(identity.name)) throw new Refusal("remote terminal has no registered incarnation");
  const target = `${host}/${identity.name}`;
  return async (cmd, argv, opts) => {
    const [json, verb, id, ...args] = argv;
    if (cmd !== "hc" || json !== "--json" || id !== ref.id || verb === undefined)
      throw new Refusal("remote terminal operation is not address-bound");
    const raw = await exec("hc", ["--json", "get", target]);
    if (raw.code !== 0) {
      // Give a disappeared terminal to the existing probe/close logic; never perform the requested effect.
      if (verb === "get" || raw.code === 3) return raw;
      throw new Refusal("remote terminal identity could not be read");
    }
    const t: unknown = JSON.parse(raw.stdout);
    if (
      typeof t !== "object" ||
      t === null ||
      !matches(Object.fromEntries(Object.entries(t)), ref, identity) ||
      Reflect.get(t, "created_ms") !== identity.created
    )
      throw new Refusal("remote terminal incarnation changed; no operation sent");
    if (verb === "get") return raw;
    if (verb === "send") {
      if (Reflect.get(t, "state") !== "live" || args[0] !== "--if" || args[1] !== "idle")
        throw new Refusal("remote delivery requires an explicit hc idle gate");
    } else if (verb !== "read" && verb !== "kill" && verb !== "rm") {
      throw new Refusal("remote terminal operation is not supported");
    }
    return exec(cmd, [json, verb, target, ...args], opts);
  };
}

export async function closeRemote(exec: Exec, ref: SessionRef): Promise<void> {
  const guarded = remoteExec(exec, ref);
  try {
    const t = await hcCall(guarded, ["get", ref.id]);
    if (t["state"] === "live") await hcCall(guarded, ["kill", ref.id]);
    // If it is still live, stop here; on a later verified retry, get decides whether kill is needed.
    await hcCall(guarded, ["rm", ref.id]);
  } catch (e) {
    if (!isKind(e, "not_found")) throw e;
  }
}

import { resolve } from "node:path";
import type { Deps } from "./harness.ts";
import { Refusal } from "./refusal.ts";
import { listSecrets } from "./vault-store.ts";

export type LaneVaultProxy = { readonly url: string; readonly token: string; readonly pid: number };

const PROXY_START_TIMEOUT_MS = 5_000;
const CLI_PATH = resolve(import.meta.dir, "cli.ts");

/** Active (non-revoked) vault secret IDs only; never reads or exposes secret values. */
export function activeVaultSecretIds(root: string): string[] {
  return listSecrets(root)
    .filter((s) => !s.revoked)
    .map((s) => s.id);
}

/** One-line brief note naming available secret IDs and the vault fetch command. */
export function vaultBriefNote(doriCmd: string, ids: readonly string[]): string {
  if (ids.length === 0) return "";
  return (
    `Vault secrets available (IDs only; never request raw secrets): ${ids.join(", ")}. ` +
    `Access via \`${doriCmd} vault fetch <id> <url>\`.`
  );
}

async function readFirstLine(stream: ReadableStream<Uint8Array>, timeoutMs: number): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    void reader.cancel();
  }, timeoutMs);
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (value) {
        buf += decoder.decode(value, { stream: true });
        const nl = buf.indexOf("\n");
        if (nl >= 0) return buf.slice(0, nl).trim();
      }
      if (done) {
        if (timedOut) throw new Refusal(`vault proxy startup timed out after ${timeoutMs}ms`);
        buf += decoder.decode();
        return buf.trim();
      }
    }
  } finally {
    clearTimeout(timer);
    reader.releaseLock();
  }
}

/** Spawns a per-lane `dori vault proxy --json` child, reads `{ url, token }`, and unrefs it. */
export async function spawnLaneVaultProxy(d: Deps, laneKey: string): Promise<LaneVaultProxy> {
  const proc = Bun.spawn(["bun", CLI_PATH, "vault", "proxy", "--json"], {
    env: { ...process.env, DORI_HOME: d.store.root, DORI_LANE: laneKey },
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    const line = await readFirstLine(proc.stdout, PROXY_START_TIMEOUT_MS);
    if (!line) throw new Refusal("vault proxy exited before emitting startup JSON");
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw new Refusal("vault proxy emitted invalid startup JSON");
    }
    const obj = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : undefined;
    const url = typeof obj?.["url"] === "string" ? obj["url"] : "";
    const token = typeof obj?.["token"] === "string" ? obj["token"] : "";
    if (!url || !token) throw new Refusal("vault proxy startup JSON missing url or token");
    if (!Number.isInteger(proc.pid) || proc.pid <= 0) throw new Refusal("vault proxy did not yield a valid pid");
    proc.unref();
    return { url, token, pid: proc.pid };
  } catch (err) {
    stopLaneVaultProxy(proc.pid);
    try {
      proc.kill();
    } catch {}
    if (err instanceof Refusal) throw err;
    throw new Refusal(`failed to start vault proxy: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Safely sends SIGTERM to a vault proxy pid (ignoring ESRCH); never throws. */
export function stopLaneVaultProxy(pid: number | undefined): void {
  if (pid === undefined || !Number.isInteger(pid) || pid <= 0) return;
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    // Ignore ESRCH or already-exited process.
  }
}

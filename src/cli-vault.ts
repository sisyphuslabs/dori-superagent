import { need, one, USAGE, type Args } from "./cli-args.ts";
import type { Deps } from "./harness.ts";
import { Refusal } from "./refusal.ts";
import { startVaultProxy, vaultFetch } from "./vault-exec.ts";
import { grantOrigin, listSecrets, readAudit, revokeSecret, setSecret, type SecretKind } from "./vault-store.ts";

const SECRET_KINDS: readonly SecretKind[] = ["api-key", "token", "sign-in", "note"];

async function readSecretValue(a: Args): Promise<string> {
  if (a.flags.has("value"))
    throw new Refusal("--value is refused so raw secrets never hit argv/ps; use --value-env VAR or pipe stdin");
  const envVar = one(a, "value-env");
  if (envVar !== undefined) {
    const val = process.env[envVar];
    if (!val) throw new Refusal(`environment variable ${envVar} is unset or empty`);
    return val;
  }
  if (process.stdin.isTTY) throw new Refusal("give --value-env VAR or pipe the secret on stdin");
  const val = (await Bun.stdin.text()).replace(/\r?\n$/, "");
  if (!val) throw new Refusal("secret value on stdin is empty");
  return val;
}

function parseHeaders(raw: readonly string[] | undefined): Record<string, string> | undefined {
  if (!raw || raw.length === 0) return undefined;
  const out: Record<string, string> = {};
  for (const entry of raw) {
    const idx = entry.indexOf(":");
    if (idx <= 0) throw new Refusal(`invalid --header "${entry}": expected "Name: Value"`);
    const name = entry.slice(0, idx).trim();
    if (!name || /[\r\n]/.test(name)) throw new Refusal(`invalid --header name "${name}"`);
    const value = entry.slice(idx + 1).trim();
    if (/[\r\n]/.test(value)) throw new Refusal(`invalid --header value for "${name}"`);
    out[name] = value;
  }
  return out;
}

function parseKind(raw: string | undefined): SecretKind | undefined {
  if (raw === undefined) return undefined;
  if (!(SECRET_KINDS as readonly string[]).includes(raw))
    throw new Refusal(`--kind must be one of ${SECRET_KINDS.join(", ")}`);
  return raw as SecretKind;
}

export async function runVault(d: Deps, a: Args, sub: string | undefined): Promise<number> {
  const json = one(a, "json") === "true";
  if (sub === "set") {
    const id = need(a.pos[2], "secret id");
    const origins = a.flags.get("origin") ?? [];
    if (origins.length === 0) throw new Refusal(`missing --origin\n\n${USAGE}`);
    const value = await readSecretValue(a);
    const paths = a.flags.get("path");
    const kind = parseKind(one(a, "kind"));
    const label = one(a, "label");
    const headerName = one(a, "header");
    const headerPrefix = one(a, "prefix");
    const meta = setSecret(
      d.store.root,
      {
        id,
        value,
        origins,
        ...(paths !== undefined ? { paths } : {}),
        ...(kind !== undefined ? { kind } : {}),
        ...(label !== undefined ? { label } : {}),
        ...(headerName !== undefined ? { headerName } : {}),
        ...(headerPrefix !== undefined ? { headerPrefix } : {}),
      },
      { env: process.env, now: d.now() },
    );
    console.log(
      json ? JSON.stringify(meta) : `VAULT_SET ${meta.id} origins=${meta.allowedOrigins.join(",")} last4=${meta.last4}`,
    );
    return 0;
  }
  if (sub === "list") {
    const all = one(a, "all") === "true";
    const items = listSecrets(d.store.root, { includeRevoked: all });
    if (json) {
      console.log(JSON.stringify(items));
      return 0;
    }
    for (const item of items) {
      const rev = item.revoked ? " [REVOKED]" : "";
      console.log(`${item.id} ${item.kind} last4=${item.last4}${rev} origins=${item.allowedOrigins.join(",")}`);
    }
    return 0;
  }
  if (sub === "grant") {
    const id = need(a.pos[2], "secret id");
    const origin = need(one(a, "origin"), "--origin");
    const paths = a.flags.get("path");
    const meta = grantOrigin(d.store.root, id, origin, paths, d.now());
    const canonical = new URL(origin).origin;
    console.log(json ? JSON.stringify(meta) : `VAULT_GRANTED ${meta.id} origin=${canonical}`);
    return 0;
  }
  if (sub === "revoke") {
    const id = need(a.pos[2], "secret id");
    const meta = revokeSecret(d.store.root, id, d.now());
    console.log(json ? JSON.stringify(meta) : `VAULT_REVOKED ${meta.id}`);
    return 0;
  }
  if (sub === "audit") {
    const limitRaw = one(a, "limit");
    let limit: number | undefined;
    if (limitRaw !== undefined) {
      limit = Number(limitRaw);
      if (!Number.isInteger(limit) || limit < 1) throw new Refusal("--limit must be a positive integer");
    }
    const entries = readAudit(d.store.root, limit);
    if (json) {
      console.log(JSON.stringify(entries));
      return 0;
    }
    for (const e of entries) {
      const tail = [e.lane ? `lane=${e.lane}` : "", e.reason ? `reason=${e.reason}` : ""].filter(Boolean).join(" ");
      console.log(
        `${e.at} ${e.outcome.toUpperCase()} ${e.itemId} ${e.method} ${e.origin}${e.path}${tail ? ` ${tail}` : ""}`,
      );
    }
    return 0;
  }
  if (sub === "fetch") {
    const id = need(a.pos[2], "secret id");
    const url = need(a.pos[3], "url");
    const method = one(a, "method");
    const headers = parseHeaders(a.flags.get("header"));
    const body = one(a, "data");
    const lane = process.env["DORI_LANE"];
    const res = await vaultFetch(
      d.store.root,
      {
        id,
        url,
        ...(method !== undefined ? { method } : {}),
        ...(headers !== undefined ? { headers } : {}),
        ...(body !== undefined ? { body } : {}),
        ...(lane ? { lane } : {}),
      },
      { env: process.env, now: d.now },
    );
    console.log(json ? JSON.stringify(res) : `HTTP ${res.status}\n${res.body}`);
    return 0;
  }
  if (sub === "proxy") {
    const lane = process.env["DORI_LANE"];
    const proxy = startVaultProxy(d.store.root, {
      env: process.env,
      now: d.now,
      ...(lane ? { lane } : {}),
    });
    console.log(
      json
        ? JSON.stringify({ url: proxy.url, token: proxy.token })
        : `VAULT_PROXY url=${proxy.url} token=${proxy.token}`,
    );
    await new Promise<void>((resolve) => {
      const shutdown = (): void => {
        process.off("SIGINT", shutdown);
        process.off("SIGTERM", shutdown);
        proxy.stop();
        resolve();
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
    });
    return 0;
  }
  throw new Refusal(`unknown vault command ${sub ?? "(missing)"}\n\n${USAGE}`);
}

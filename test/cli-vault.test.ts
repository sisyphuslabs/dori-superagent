import { afterEach, expect, test } from "bun:test";
import { resolve } from "node:path";
import { main } from "../src/cli.ts";
import { setup } from "./harness-setup.ts";

const SECRET_A = "sk-live-cli-vault-9f8e7d6c5b4a";
const ENV_KEY = "DORI_TEST_VAULT_CLI_SECRET";
const CLI_PATH = resolve(import.meta.dir, "..", "src", "cli.ts");

const cleanups: (() => void)[] = [];

afterEach(() => {
  delete process.env[ENV_KEY];
  delete process.env["DORI_LANE"];
  while (cleanups.length > 0) cleanups.pop()?.();
});

async function runCli(
  argv: readonly string[],
  d: ReturnType<typeof setup>["d"],
): Promise<{ code: number; out: string }> {
  const lines: string[] = [];
  const orig = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.join(" "));
  };
  try {
    const code = await main(argv, d);
    return { code, out: lines.join("\n") };
  } finally {
    console.log = orig;
  }
}

test("vault set refuses --value, stores via --value-env, and never leaks secret in stdout/json", async () => {
  const { d } = setup();
  await expect(
    runCli(["vault", "set", "api-token", "--origin", "https://api.example.com", "--value", SECRET_A], d),
  ).rejects.toThrow("--value is refused");

  process.env[ENV_KEY] = SECRET_A;
  const setRes = await runCli(
    [
      "vault",
      "set",
      "api-token",
      "--origin",
      "https://api.example.com",
      "--kind",
      "api-key",
      "--label",
      "Example API",
      "--value-env",
      ENV_KEY,
    ],
    d,
  );
  expect(setRes.code).toBe(0);
  expect(setRes.out).toBe("VAULT_SET api-token origins=https://api.example.com last4=5b4a");
  expect(setRes.out).not.toContain(SECRET_A);

  const listJson = await runCli(["vault", "list", "--json"], d);
  expect(listJson.code).toBe(0);
  expect(listJson.out).not.toContain(SECRET_A);
  const items = JSON.parse(listJson.out) as { id: string; kind: string; last4: string; allowedOrigins: string[] }[];
  expect(items).toHaveLength(1);
  expect(items[0]?.id).toBe("api-token");
  expect(items[0]?.kind).toBe("api-key");
  expect(items[0]?.last4).toBe("5b4a");
  expect(items[0]?.allowedOrigins).toEqual(["https://api.example.com"]);

  const grantRes = await runCli(
    ["vault", "grant", "api-token", "--origin", "https://api2.example.com", "--path", "/v1"],
    d,
  );
  expect(grantRes.code).toBe(0);
  expect(grantRes.out).toBe("VAULT_GRANTED api-token origin=https://api2.example.com");

  const listText = await runCli(["vault", "list"], d);
  expect(listText.out).toContain(
    "api-token api-key last4=5b4a origins=https://api.example.com,https://api2.example.com",
  );
  expect(listText.out).not.toContain(SECRET_A);

  const revRes = await runCli(["vault", "revoke", "api-token", "--json"], d);
  expect(revRes.code).toBe(0);
  expect(revRes.out).not.toContain(SECRET_A);
  expect((JSON.parse(revRes.out) as { revoked: boolean }).revoked).toBe(true);

  const activeList = await runCli(["vault", "list"], d);
  expect(activeList.out).toBe("");

  const allList = await runCli(["vault", "list", "--all"], d);
  expect(allList.out).toContain("[REVOKED]");
  expect(allList.out).not.toContain(SECRET_A);
});

test("vault fetch injects auth header, scrubs echoed secret, and logs approved/refused in audit", async () => {
  const { d } = setup();
  let seenAuth = "";
  let seenCustom = "";
  let seenBody = "";
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      seenAuth = req.headers.get("authorization") ?? "";
      seenCustom = req.headers.get("x-custom") ?? "";
      seenBody = await req.text();
      return new Response(`echo:${SECRET_A}:body=${seenBody}`, {
        status: 200,
        headers: { "content-type": "text/plain", "x-echo": SECRET_A },
      });
    },
  });
  cleanups.push(() => {
    void server.stop(true);
  });

  const origin = `http://127.0.0.1:${server.port}`;
  process.env[ENV_KEY] = SECRET_A;
  process.env["DORI_LANE"] = "vault-test-lane";
  await runCli(["vault", "set", "local-api", "--origin", origin, "--value-env", ENV_KEY], d);

  await expect(
    runCli(["vault", "fetch", "local-api", `${origin}/ok`, "--header", "malformed-header"], d),
  ).rejects.toThrow("invalid --header");

  const okJson = await runCli(
    [
      "vault",
      "fetch",
      "local-api",
      `${origin}/ok`,
      "--method",
      "POST",
      "--header",
      "X-Custom: hello",
      "--data",
      "ping",
      "--json",
    ],
    d,
  );
  expect(okJson.code).toBe(0);
  expect(seenAuth).toBe(`Bearer ${SECRET_A}`);
  expect(seenCustom).toBe("hello");
  expect(seenBody).toBe("ping");
  expect(okJson.out).not.toContain(SECRET_A);
  const parsed = JSON.parse(okJson.out) as {
    status: number;
    headers: Record<string, string>;
    body: string;
    redacted: boolean;
  };
  expect(parsed.status).toBe(200);
  expect(parsed.redacted).toBe(true);
  expect(parsed.body).toBe("echo:[REDACTED]:body=ping");
  expect(parsed.headers["x-echo"]).toBe("[REDACTED]");

  const okText = await runCli(["vault", "fetch", "local-api", `${origin}/ok`], d);
  expect(okText.code).toBe(0);
  expect(okText.out).toBe("HTTP 200\necho:[REDACTED]:body=");
  expect(okText.out).not.toContain(SECRET_A);

  await expect(runCli(["vault", "fetch", "local-api", "https://evil.example.com/steal"], d)).rejects.toThrow();

  const auditJson = await runCli(["vault", "audit", "--limit", "10", "--json"], d);
  expect(auditJson.code).toBe(0);
  expect(auditJson.out).not.toContain(SECRET_A);
  const entries = JSON.parse(auditJson.out) as { outcome: string; itemId: string; origin: string; lane?: string }[];
  expect(entries.length).toBe(3);
  expect(entries[0]?.outcome).toBe("allowed");
  expect(entries[0]?.lane).toBe("vault-test-lane");
  expect(entries[2]?.outcome).toBe("refused");
  expect(entries[2]?.origin).toBe("https://evil.example.com");

  const auditText = await runCli(["vault", "audit"], d);
  expect(auditText.out).toContain("ALLOWED local-api");
  expect(auditText.out).toContain("REFUSED local-api");
  expect(auditText.out).not.toContain(SECRET_A);
});

test("vault proxy prints json endpoint/token and exits cleanly on SIGTERM", async () => {
  const { d } = setup();
  const proc = Bun.spawn([process.execPath, CLI_PATH, "vault", "proxy", "--json"], {
    env: { ...process.env, DORI_HOME: d.store.root },
    stdout: "pipe",
    stderr: "pipe",
  });
  cleanups.push(() => {
    proc.kill("SIGKILL");
  });

  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  while (!buf.includes("\n")) {
    const chunk = await reader.read();
    if (chunk.done) break;
    buf += decoder.decode(chunk.value, { stream: true });
  }
  reader.releaseLock();

  const info = JSON.parse(buf.trim()) as { url: string; token: string };
  expect(info.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  expect(info.token.length).toBe(64);

  const unauth = await fetch(info.url);
  expect(unauth.status).toBe(401);

  proc.kill("SIGTERM");
  expect(await proc.exited).toBe(0);
});

test("vault set reads secret from piped stdin without echoing it", async () => {
  const { d } = setup();
  const proc = Bun.spawn(
    [process.execPath, CLI_PATH, "vault", "set", "stdin-key", "--origin", "https://api.example.com"],
    {
      env: { ...process.env, DORI_HOME: d.store.root },
      stdin: new Response(`${SECRET_A}\n`),
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  expect(code).toBe(0);
  expect(stderr).toBe("");
  expect(stdout.trim()).toBe("VAULT_SET stdin-key origins=https://api.example.com last4=5b4a");
  expect(stdout).not.toContain(SECRET_A);
});

test("unknown vault subcommand or invalid flags are refused", async () => {
  const { d } = setup();
  await expect(runCli(["vault", "nope"], d)).rejects.toThrow("unknown vault command");
  await expect(runCli(["vault"], d)).rejects.toThrow("unknown vault command");
  await expect(runCli(["vault", "audit", "--limit", "0"], d)).rejects.toThrow("--limit must be a positive integer");
});

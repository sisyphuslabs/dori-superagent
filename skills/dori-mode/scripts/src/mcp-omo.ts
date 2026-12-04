/**
 * omo 를 RPC 모드로 띄우는 한 곳. 상속된 SENPI_ENGINE_TRUST / SENPI_ENGINE_TRUST_HOP 가 남아 있으면 자식 omo 가
 * `trust-load-mismatch` 로 즉시 죽으므로(실측: exit 78, stdout 0줄) 그 둘만 빼고 넘긴다.
 */
import type { OmChild } from "./mcp-rpc.ts";

const DROPPED = new Set(["SENPI_ENGINE_TRUST", "SENPI_ENGINE_TRUST_HOP"]);

export const omoAgentDir = (env: Readonly<Record<string, string | undefined>> = process.env): string =>
  env["OMO_CODING_AGENT_DIR"] ?? env["SENPI_CODING_AGENT_DIR"] ?? `${env["HOME"] ?? ""}/.omo/agent`;

export const omoEnvironment = (
  agentDir: string,
  source: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> => {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined && !DROPPED.has(key)) env[key] = value;
  }
  return { ...env, OMO_CODING_AGENT_DIR: agentDir, SENPI_CODING_AGENT_DIR: agentDir };
};

export const spawnOmoRpc = (env: Readonly<Record<string, string>>): OmChild => {
  const child = Bun.spawn(["omo", "--mode", "rpc", "--no-session"], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: { ...env },
  });
  return {
    stdin: { write: (chunk: string) => child.stdin.write(chunk) },
    stdout: child.stdout as ReadableStream<Uint8Array>,
    stderr: child.stderr as ReadableStream<Uint8Array>,
    kill: () => child.kill(),
  };
};

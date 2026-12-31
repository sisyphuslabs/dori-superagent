/** Two Doris with their own homes on one fake Slack, by the real commands. */
import { afterEach, beforeEach } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { withState } from "./fakes.ts";

/** Every write to a file fails, as on a full disk; what is printed goes to a pipe. */
export const FULL_DISK = ["sh", "-c", `trap '' XFSZ; ulimit -f 0; exec "$@"`, "sh"];

/** To be called once in each test file: its hooks belong to that file. */
export const twoMachines = () => {
  let current: ReturnType<typeof withState>;
  const state = {
    get dir() {
      return current.dir;
    },
  };
  beforeEach(() => {
    current = withState();
    // Every request is written down, so a refused command can be shown to have made none.
    writeFileSync(
      join(state.dir, "slack.ts"),
      `import { appendFileSync, existsSync, readFileSync } from "node:fs";
      globalThis.fetch = (async (url, init) => {
        const method = String(url).split("/").pop();
        try {
          appendFileSync(${JSON.stringify(join(state.dir, "calls"))}, method + "\\n");
        } catch {
          console.log("CALL " + method);
        }
        const q = new URLSearchParams(String(init?.body ?? String(url).split("?")[1] ?? ""));
        const said = method.startsWith("conversations.replies") && existsSync(${JSON.stringify(join(state.dir, "said.json"))}) ? JSON.parse(readFileSync(${JSON.stringify(join(state.dir, "said.json"))}, "utf8")) : [];
        return Response.json({ ok: true, user_id: "U_DORI", channel: "C1", ts: "9.1", messages: said.filter((m) => (!q.get("ts") || m.thread_ts === q.get("ts")) && Number(m.ts) > Number(q.get("oldest") ?? 0)) });
      });`,
    );
  });
  afterEach(() => current.done());

  const calls = (): string[] => {
    const file = join(state.dir, "calls");
    return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : [];
  };

  const machine = (name: "old" | "next", answerRight: unknown = "required", under: readonly string[] = []) => {
    const home = join(state.dir, name);
    const config = join(state.dir, `${name}.json`);
    writeFileSync(config, JSON.stringify({ answerRight, stateDir: home }));
    return Object.assign(ran, { start });
    function start(...args: string[]) {
      const cli = join(import.meta.dir, "../src/cli.ts");
      return Bun.spawn([...under, process.execPath, "--preload", join(state.dir, "slack.ts"), cli, ...args], {
        env: {
          PATH: process.env["PATH"],
          HOME: home,
          DORI_CONFIG: config,
          DORI_SLACK_TOKEN: "xoxb-fake",
          DORI_SLACK_COOKIE: "made-up",
          DORI_MACHINE_ID: (name === "old" ? "a" : "b").repeat(32),
        },
        stdout: "pipe",
        stderr: "pipe",
      });
    }
    async function ran(...args: string[]) {
      const proc = start(...args);
      const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      return { code: await proc.exited, said: (out + err).trim() };
    }
  };
  return { state, calls, machine };
};

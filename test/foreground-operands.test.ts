import { describe, expect, test } from "bun:test";
import { interactiveShellInFront } from "../src/runtime/foreground.ts";
import type { ForegroundProcess } from "../src/runtime/types.ts";

describe("interactiveShellInFront reads a shell's own options only (#66)", () => {
  const p = (name: string, ...argv: string[]): ForegroundProcess => ({ name, argv });
  test.each([
    ["a script's own -c argument is the script's", [p("bash", "bash", "deploy.sh", "-c", "prod.yml")], true],
    ["a script's own -lc argument is the script's", [p("sh", "sh", "./tool.sh", "-lc")], true],
    ["after --, -c is the script's", [p("bash", "bash", "--", "-c", "x")], true],
    ["busybox sh running a script with -c", [p("busybox", "busybox", "sh", "run.sh", "-c", "x")], true],
    ["bash -o pipefail -c still runs a command", [p("bash", "bash", "-o", "pipefail", "-c", "make")], false],
    ["bash --rcfile F -c still runs a command", [p("bash", "bash", "--rcfile", "/tmp/rc", "-c", "make")], false],
    ["bash -e -c still runs a command", [p("bash", "bash", "-e", "-c", "make")], false],
    [
      "pwsh -ExecutionPolicy Bypass -Command still runs a command",
      [p("pwsh", "pwsh", "-ExecutionPolicy", "Bypass", "-Command", "ls")],
      false,
    ],
  ] as const)("%s", (_, procs, want) => {
    expect(interactiveShellInFront(procs)).toBe(want);
  });
});

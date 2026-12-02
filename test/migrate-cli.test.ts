import { describe, expect, test } from "bun:test";
import { parse, rejectFlagValues } from "../src/cli-args.ts";
import { runMigrate } from "../src/migrate-cli.ts";
import { rolesWorld } from "./migrate-setup.ts";

describe("dori migrate CLI values", () => {
  test("a placement value that looks like a flag is refused, not consumed as dry-run", async () => {
    const { w, d } = rolesWorld();
    await expect(
      runMigrate(d, parse(["migrate", "--role", "lead", "--cwd", ".", "--space", "--dry-run"])),
    ).rejects.toThrow(/looks like a flag/);
    expect(w.hc.terminals.size).toBe(0);
  });

  test("every occurrence of a placement value is checked, not only the last", async () => {
    const { w, d } = rolesWorld();
    await expect(
      runMigrate(d, parse(["migrate", "--role", "lead", "--cwd", ".", "--space", "--dry-run", "--space", "team"])),
    ).rejects.toThrow(/looks like a flag/);
    expect(() => rejectFlagValues(parse(["up", "--space", "--dry-run"]), ["space"])).toThrow(/looks like a flag/);
    expect(w.hc.terminals.size).toBe(0);
  });

  test("a flag swallowed as another option's value is refused before anything opens", async () => {
    const { w, d } = rolesWorld();
    await expect(
      runMigrate(
        d,
        parse(["migrate", "--role", "lead", "--wait-minutes", "--require-model", "wanted", "--wait-minutes", "10"]),
      ),
    ).rejects.toThrow(/looks like a flag/);
    expect(w.hc.terminals.size).toBe(0);
  });

  test("unknown options and stray arguments are refused", async () => {
    const { w, d } = rolesWorld();
    await expect(runMigrate(d, parse(["migrate", "--role", "lead", "--bogus", "x"]))).rejects.toThrow(
      /unknown migrate option/,
    );
    await expect(runMigrate(d, parse(["migrate", "--role", "lead", "extra"]))).rejects.toThrow(/unexpected argument/);
    expect(w.hc.terminals.size).toBe(0);
  });
});

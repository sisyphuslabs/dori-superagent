import { afterAll, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import type * as Fresh from "../src/cli-right.ts";
import { loadConfig } from "../src/config.ts";
import { withState } from "./fakes.ts";

const state = withState();
const { DORI_CONFIG, DORI_MACHINE_ID } = process.env;
afterAll(() => {
  state.done();
  for (const [name, was] of Object.entries({ DORI_CONFIG, DORI_MACHINE_ID }))
    if (was === undefined) delete process.env[name];
    else process.env[name] = was;
});

test("a watch from before the setting stops on a machine without an id, it does not go on without the right", async () => {
  const file = join(state.dir, "config.json");
  Object.assign(process.env, { DORI_CONFIG: file, DORI_MACHINE_ID: "none" });
  writeFileSync(file, "{}");
  // The name of the machine is kept for the whole process, so this test takes a module that has none yet.
  const fresh = "../src/cli-right.ts?no-id";
  const { watchedRight } = (await import(fresh)) as typeof Fresh;
  const watched = watchedRight(await loadConfig());
  expect(await watched.write(async () => "sent")).toBe("sent");
  writeFileSync(file, JSON.stringify({ answerRight: "required", stateDir: state.dir }));
  await expect(watched.now()).rejects.toThrow("no id of its own");
  await expect(watched.write(async () => "sent")).rejects.toThrow("no id of its own");
  writeFileSync(file, "{"); // as while a tool replaces it
  await expect(watched.now()).rejects.toThrow();
});

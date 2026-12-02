import { statSync } from "node:fs";
import { resolve } from "node:path";
import { need, one, rejectFlagValues, type Args } from "./cli-args.ts";
import type { Deps } from "./harness.ts";
import { migrate } from "./migrate.ts";
import { Refusal } from "./refusal.ts";
import type { RuntimeKind } from "./runtime/types.ts";
import type { Role } from "./store-types.ts";

const KINDS: readonly RuntimeKind[] = ["herdr", "hc"];
const ROLE_NAMES: readonly Role[] = ["lead", "duty", "duty-loop", "hourly-loop"];
const VALUE_FLAGS = ["to", "lane", "role", "cwd", "space", "require-model", "wait-minutes"] as const;
const KNOWN_FLAGS = new Set([...VALUE_FLAGS, "all", "dry-run", "resume", "help"]);

export async function runMigrate(d: Deps, a: Args): Promise<number> {
  rejectFlagValues(a, VALUE_FLAGS);
  const unknown = [...a.flags.keys()].find((f) => !KNOWN_FLAGS.has(f));
  if (unknown !== undefined) throw new Refusal(`unknown migrate option --${unknown}`);
  if (a.pos.length > 1) throw new Refusal(`unexpected argument ${a.pos[1]}`);
  const to = (one(a, "to") ?? d.choice().kind) as RuntimeKind;
  if (!KINDS.includes(to)) throw new Refusal("--to must be herdr or hc");
  const role = one(a, "role") as Role | undefined;
  if (role !== undefined && !ROLE_NAMES.includes(role))
    throw new Refusal(`--role must be one of ${ROLE_NAMES.join(", ")}`);
  const wait = Number(one(a, "wait-minutes") ?? "10");
  if (!(Number.isFinite(wait) && wait >= 0)) throw new Refusal("--wait-minutes must be a number of minutes, 0 or more");
  const lane = one(a, "lane");
  if (lane !== undefined) need(lane, "--lane key");
  const cwdArg = one(a, "cwd");
  const space = one(a, "space");
  const requireModel = one(a, "require-model");
  if (cwdArg !== undefined && cwdArg.trim() === "") throw new Refusal("--cwd needs a non-empty directory");
  if (space !== undefined && space.trim() === "") throw new Refusal("--space needs a non-empty name");
  if (requireModel !== undefined && requireModel.trim() === "")
    throw new Refusal("--require-model needs a non-empty model string");
  if (
    (cwdArg !== undefined || space !== undefined || requireModel !== undefined) &&
    (role === undefined || one(a, "all") === "true")
  )
    throw new Refusal("--cwd/--space/--require-model need --role and no --all");
  const cwd = cwdArg === undefined ? undefined : resolve(cwdArg);
  if (cwd !== undefined && !statSync(cwd, { throwIfNoEntry: false })?.isDirectory())
    throw new Refusal(`no directory ${cwd}`);
  return migrate(
    d,
    { ...(lane === undefined ? {} : { lane }), ...(role === undefined ? {} : { role }), all: one(a, "all") === "true" },
    {
      to,
      dryRun: one(a, "dry-run") === "true",
      waitMinutes: wait,
      resume: one(a, "resume") === "true",
      ...(cwd === undefined ? {} : { cwd }),
      ...(space === undefined ? {} : { space }),
      ...(requireModel === undefined ? {} : { requireModel }),
      sleep: Bun.sleep,
      log: console.log,
    },
  );
}

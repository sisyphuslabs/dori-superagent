import { USAGE } from "./cli-args.ts";
import type { MigrateOpts } from "./migrate-capture.ts";
import { Refusal } from "./refusal.ts";
import type { Role } from "./store-types.ts";

export type Target = { readonly lane?: string; readonly role?: Role; readonly all?: boolean };

const LOOP_ROLES: readonly Role[] = ["duty-loop", "hourly-loop"];

/** Target and placement validation shared by the CLI and programmatic callers. */
export function validateTarget(t: Target, opts: MigrateOpts): void {
  const chosen = [t.lane !== undefined, t.role !== undefined, t.all === true].filter(Boolean).length;
  if (chosen !== 1) throw new Refusal(`give exactly one of --lane K, --role R or --all\n\n${USAGE}`);
  if (
    (t.lane !== undefined || t.all === true) &&
    (opts.cwd !== undefined || opts.space !== undefined || opts.requireModel !== undefined)
  )
    throw new Refusal("--cwd/--space/--require-model apply to --role only");
  if ((opts.space !== undefined || opts.requireModel !== undefined) && opts.cwd === undefined)
    throw new Refusal("--space/--require-model need --cwd: name the replacement directory explicitly");
  if (opts.cwd !== undefined && opts.cwd.trim() === "") throw new Refusal("--cwd needs a non-empty directory");
  if (opts.space !== undefined && opts.space.trim() === "") throw new Refusal("--space needs a non-empty name");
  if (t.role !== undefined && LOOP_ROLES.includes(t.role) && opts.requireModel !== undefined)
    throw new Refusal("--require-model needs an agent role (lead or duty)");
}

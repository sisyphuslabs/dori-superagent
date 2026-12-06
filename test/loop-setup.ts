import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { backlogAdd } from "../src/backlog.ts";
import type { Exec } from "../src/runtime/exec.ts";
import { loopTick } from "../src/loop.ts";
import { World, href } from "./fake.ts";

export function setup(opts: { lead?: boolean; exec?: (inner: Exec) => Exec } = {}) {
  const w = new World();
  if (opts.exec) w.exec = opts.exec(w.exec);
  const d = w.deps();
  const lead = w.addPane("w1:p1", "idle");
  if (opts.lead !== false) d.store.setRole("lead", href("w1:p1"));
  const brief = join(d.store.root, "brief.md");
  writeFileSync(brief, "Do the thing.\nPlacement: none\n");
  const add = (id: string, o: Parameters<typeof backlogAdd>[3] = {}) =>
    backlogAdd(d, id, brief, { cwd: d.store.root, ...o });
  const tick = (o: Parameters<typeof loopTick>[1] = {}) => loopTick(d, { force: true, ...o });
  // A destructive call is one that closes a session or lands a merge: the shape is a verb pair in argv, so match on
  // the leading args. Matching the joined line would flag any path that merely contains the word (a lane worktree named
  // `prepush-...` made every `tab create --cwd <path>` look destructive), which is an environment-dependent failure.
  // Lane git calls start with option values first (`-C <dir>`, `-c k=v`, `--no-pager`), so skip those and their values,
  // then "only the loop never pushes" holds for every spelling of the push.
  const destructive = () =>
    w.calls.filter((c) => {
      const argv = c.argv;
      if (argv[0] === "pane" && argv[1] === "close") return true;
      if (argv[0] === "tab" && argv[1] === "close") return true;
      if (argv[0] === "pr" && argv[1] === "merge") return true;
      let i = 0;
      for (let a = argv[0]; a?.startsWith("-"); a = argv[i]) i += a === "-C" || a === "-c" ? 2 : 1;
      return c.cmd === "git" && argv[i] === "push";
    });
  return { w, d, lead, brief, add, tick, destructive };
}

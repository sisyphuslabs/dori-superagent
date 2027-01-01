// Stand-ins for ordering tests: they put another actor, or a failure, at one exact step of a flow.
import type { FlowDeps } from "../src/done-flow.ts";
import { type Lane, Registry } from "../src/registry.ts";

type Match = (argv: readonly string[]) => boolean;

/** `deps` in which another actor acts once, right before the first command `when` matches is answered. */
export const withActor = (
  deps: FlowDeps,
  when: Match,
  act: (argv: readonly string[]) => Promise<unknown>,
): FlowDeps => {
  let acted = false;
  return {
    ...deps,
    run: async (argv, opts) => {
      if (!acted && when(argv)) {
        acted = true;
        await act(argv);
      }
      return deps.run(argv, opts);
    },
  };
};

/** `deps` in which every command `when` matches throws: a step that keeps failing. */
export const withFailure = (deps: FlowDeps, when: Match, message: string): FlowDeps => ({
  ...deps,
  run: async (argv, opts) => {
    if (when(argv)) throw new Error(message);
    return deps.run(argv, opts);
  },
});

/** A registry in which `land` runs once, right after its first read: another writer between a read and the write. */
export const withWriterAfterRead = (stateDir: string, land: (read: Lane | null) => Promise<unknown>): Registry => {
  const registry = new Registry(stateDir);
  let landed = false;
  registry.read = async (key) => {
    const read = await Registry.prototype.read.call(registry, key);
    if (landed) return read;
    landed = true;
    await land(read);
    return read;
  };
  return registry;
};

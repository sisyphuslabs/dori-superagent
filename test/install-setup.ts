import { afterEach } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// The real install.sh over a checkout of a local upstream; a stub `bun` stands in for `bun install` and `bun link`,
// and a stub `curl` serves a stand-in Doriterm installer that records how it was run.
const script = resolve(import.meta.dir, "../install.sh");
const gitEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
};
const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

export const git = (cwd: string, ...argv: string[]): string => {
  const r = Bun.spawnSync(["git", ...argv], { cwd, env: gitEnv });
  if (r.exitCode !== 0) throw new Error(`git ${argv.join(" ")}: ${r.stderr}`);
  return r.stdout.toString().trim();
};

export function setup() {
  const root = mkdtempSync(join(tmpdir(), "dori-install-"));
  roots.push(root);
  const upstream = join(root, "upstream");
  const src = join(root, "src");
  const home = join(root, "home");
  const bin = join(root, "bin");
  const cli = "skills/dori-mode/scripts/src/cli.ts";
  mkdirSync(join(upstream, "skills/dori-mode/scripts/src"), { recursive: true });
  mkdirSync(join(upstream, "skills/dori-mode/references"), { recursive: true });
  writeFileSync(join(upstream, cli), "v1\n");
  writeFileSync(join(upstream, "skills/dori-mode/references/config.example.json"), "{}\n");
  git(upstream, "init", "-q", "-b", "main");
  git(upstream, "add", ".");
  git(upstream, "commit", "-qm", "v1");
  git(root, "clone", "-q", upstream, src);
  mkdirSync(home);
  mkdirSync(bin);
  symlinkSync(Bun.which("git") ?? "/usr/bin/git", join(bin, "git"));
  writeFileSync(join(bin, "bun"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(bin, "bun"), 0o755);
  // Prints a script that records its arguments; DORITERM_FAIL=1 makes that script fail like a broken install would.
  writeFileSync(
    join(bin, "curl"),
    `#!/bin/sh\nfor url; do :; done\necho "$url" >> "$HOME/doriterm-installer-url"\nprintf '%s\\n' 'echo "$*" >> "$HOME/doriterm-installer-args"; [ -z "$DORITERM_FAIL" ]'\n`,
  );
  chmodSync(join(bin, "curl"), 0o755);
  const upstreamCommit = (text: string) => {
    writeFileSync(join(upstream, cli), text);
    git(upstream, "commit", "-qam", text.trim());
  };
  const install = (env: Record<string, string> = {}) => {
    const r = Bun.spawnSync(["bash", script], {
      env: {
        ...gitEnv,
        HOME: home,
        XDG_STATE_HOME: join(home, ".local/state"),
        XDG_CONFIG_HOME: join(home, ".config"),
        DORI_SRC: src,
        SKILLS_DIR: join(home, "skills"),
        // Only the system directories beside the stubs, so nothing else on the developer's PATH is seen.
        PATH: `${bin}:/usr/bin:/bin`,
        DORI_NO_DORITERM: "1",
        BUN_INSTALL: "",
        ...env,
      },
    });
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
  };
  const installerRuns = (): string[] => {
    const file = join(home, "doriterm-installer-args");
    return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : [];
  };
  return { root, upstream, src, home, bin, cli, upstreamCommit, install, installerRuns };
}

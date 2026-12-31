import { expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { setup } from "./install-setup.ts";

const program = (path: string, body: string): void => {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
};

/** A home where Bun's own installer ran and nothing put its folder on PATH: what ssh, systemd and cron see. */
function freshBun() {
  const s = setup();
  const bunBin = join(s.home, ".bun/bin");
  mkdirSync(bunBin, { recursive: true });
  renameSync(join(s.bin, "bun"), join(bunBin, "bun"));
  program(join(bunBin, "bun"), `[ "$1" != link ] || ln -sf "$HOME/dori-cli" "$HOME/.bun/bin/dori"`);
  program(join(s.home, "dori-cli"), 'echo "dori $* $(command -v bun)"');
  return { ...s, bunBin, local: join(s.home, ".local/bin/dori") };
}

const run = (path: string) =>
  Bun.spawnSync([path, "boot", "a b"], { env: { PATH: "/usr/bin:/bin" } })
    .stdout.toString()
    .trim();

test("Bun off PATH is found where its installer put it, and dori then runs from a plain shell", () => {
  const { home, install, bunBin, local } = freshBun();
  const r = install();
  expect([r.code, r.err]).toEqual([0, expect.not.stringContaining("bun is required")]);
  expect(run(local)).toBe(`dori boot a b ${join(bunBin, "bun")}`);
  expect(r.out).toContain(".local/bin");
  expect(readFileSync(local, "utf8")).toContain(`:${join(home, ".local/bin")}:`);
  expect(install().code).toBe(0);
  expect(run(local)).toStartWith("dori boot");
});

test("a dori of someone else's in ~/.local/bin is left alone, also behind a link", () => {
  const { home, install, local } = freshBun();
  mkdirSync(join(home, ".local/bin"), { recursive: true });
  program(join(home, "theirs"), "echo theirs");
  symlinkSync(join(home, "theirs"), local);
  const r = install();
  expect(r.code).toBe(0);
  expect(run(local)).toBe("theirs");
  expect(r.err).toContain(local);
  expect(r.out).not.toContain(".local/bin");
});

test("another dori on PATH gets no second one; the one in Bun's folder is not enough, since other shells miss it", () => {
  const { bin, home, bunBin, install, local } = freshBun();
  const path = `${bin}:/usr/bin:/bin`;
  program(join(bin, "dori"), "exit 0");
  expect(install().code).toBe(0);
  expect(existsSync(local)).toBe(false);
  rmSync(join(bin, "dori"));
  expect(install({ PATH: `${bunBin}:${path}` }).code).toBe(0);
  expect(run(local)).toStartWith("dori boot");
  // A later install finds its own file first on PATH and still refreshes it.
  writeFileSync(local, "#!/bin/sh\n# written by dori's install.sh\nexit 9\n");
  expect(install({ PATH: `${join(home, ".local/bin")}:${path}` }).code).toBe(0);
  expect(run(local)).toStartWith("dori boot");
});

test("a missing omo is named with the line that installs it; a present one is not mentioned", () => {
  const { bin, install } = setup();
  expect(install().err).toContain("https://get.omo.dev/install.sh");
  program(join(bin, "omo"), "exit 0");
  program(join(bin, "gh"), "exit 0");
  expect(install().err).not.toContain("missing");
});

test("the config a fresh install writes names no runtime, so Dori takes the one that is installed", () => {
  const example = join(import.meta.dir, "../skills/dori-mode/references/config.example.json");
  const keys = Object.keys(JSON.parse(readFileSync(example, "utf8")) as object);
  expect(keys.filter((k) => k === "runtime" || k === "leadRuntime")).toEqual([]);
});

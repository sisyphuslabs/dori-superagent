import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Deps } from "./harness.ts";

/** The built-in reviewer's whole tool set: it can read files, but it cannot run git or gh, push or open a PR. */
export const REVIEWER_TOOLS = "read,grep,find,ls";

/**
 * A throwaway directory for one review. It holds `pr.md` (the PR text), `pr.diff`, and `repo/`, the exact head
 * checked out detached with no remote configured. The reviewer gets it as its cwd, so it never works in the caller's
 * checkout. The caller removes the directory.
 */
export async function reviewSandbox(d: Deps, repo: string, number: number, sha: string): Promise<string> {
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`refusing to fetch head ${JSON.stringify(sha)}: not a commit sha`);
  const parent = join(d.store.root, "review-sandbox");
  mkdirSync(parent, { recursive: true });
  const dir = mkdtempSync(join(parent, `${repo.replace("/", "__")}_${number}-`));
  const run = async (cmd: string, argv: readonly string[]): Promise<string> => {
    const r = await d.exec(cmd, argv);
    if (r.code !== 0) throw new Error(`${cmd} ${argv.join(" ")} failed: ${(r.stderr || r.stdout).trim()}`);
    return r.stdout;
  };
  const checkout = join(dir, "repo");
  // gh's own login and host, so the fetch works wherever the gh calls above did (SSH-set-up gh, GitHub Enterprise).
  const host = process.env["GH_HOST"] || "github.com";
  const auth = ["-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential"];
  const tasks = [
    run("gh", ["pr", "view", String(number), "--repo", repo]),
    run("gh", ["pr", "diff", String(number), "--repo", repo]),
    (async (): Promise<void> => {
      await run("git", ["init", "-q", checkout]);
      await run("git", [...auth, "-C", checkout, "fetch", "-q", "--depth", "1", `https://${host}/${repo}.git`, sha]);
      await run("git", ["-C", checkout, "checkout", "-q", "--detach", sha]);
    })(),
  ] as const;
  try {
    const [prMd, prDiff] = await Promise.all(tasks);
    writeFileSync(join(dir, "pr.md"), prMd);
    writeFileSync(join(dir, "pr.diff"), prDiff);
    // gh pr view/diff read the PR's mutable head, not `sha`; re-check headRefOid so pr.diff never disagrees with repo/.
    const afterOut = JSON.parse(
      await run("gh", ["pr", "view", String(number), "--repo", repo, "--json", "headRefOid"]),
    ) as { headRefOid?: unknown };
    const after = String(afterOut.headRefOid ?? "");
    if (after !== sha) {
      throw new Error(
        `PR ${repo}#${number} head moved from ${sha.slice(0, 12)} to ${after.slice(0, 12)} while fetching review diff`,
      );
    }
    return dir;
  } catch (e) {
    await Promise.allSettled(tasks);
    rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}

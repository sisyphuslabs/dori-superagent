// The checkout the services run is the deployed code: a branch switched or a file edited there changes what runs.
// A lane once worked straight in it because the lead's brief named it as the work repository (2026-11-29,
// discord-bot-call-ignore), and nothing but a prompt line said not to. So a brief that names it, or a lane cwd inside
// it, gets the lane its own worktree on branch lane/<key>, and the brief is pointed there before the lane reads it.
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { configKey, type Deps } from "./harness.ts";
import { tellLead } from "./inbox.ts";
import { Refusal } from "./refusal.ts";

/** The deployed checkout (`liveRepo` in config.json); absent means no checkout is guarded. */
export const liveRepo = (d: Deps): string | undefined => {
  const v = configKey(d.store.root, "liveRepo");
  return typeof v === "string" && v ? resolve(v.replace(/^~(?=\/)/, homedir())) : undefined;
};

const reEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const pathRe = (live: string): RegExp => {
  const home = homedir();
  const forms = [live, ...(live.startsWith(`${home}/`) ? [`~${live.slice(home.length)}`] : [])];
  return new RegExp(`(?<![\\w.~/-])(?:${forms.map(reEscape).join("|")})(?![\\w.-])`, "g");
};
const inside = (dir: string, root: string): boolean => dir === root || dir.startsWith(`${root}/`);

export type Isolated = { readonly text: string; readonly cwd: string; readonly worktree?: string };

export async function isolateLane(d: Deps, key: string, text: string, cwd: string): Promise<Isolated> {
  const live = liveRepo(d);
  if (live === undefined) return { text, cwd };
  const re = pathRe(live);
  if (!re.test(text) && !inside(cwd, live)) return { text, cwd };
  const worktree = join(d.store.root, "worktrees", key);
  if (!existsSync(worktree)) {
    mkdirSync(join(worktree, ".."), { recursive: true });
    const r = await d.exec("git", ["-C", live, "worktree", "add", "-B", `lane/${key}`, worktree, "HEAD"]);
    if (r.code !== 0) throw new Refusal(`worktree for ${key} failed: ${(r.stderr || r.stdout).trim()}`);
  }
  const note =
    `> 작업 폴더: \`${worktree}\` (브랜치 \`lane/${key}\`). 배포본 \`${live}\` 은 서비스가 그대로 돌리는 코드라 ` +
    "읽지도 쓰지도 브랜치를 바꾸지도 않는다. push 는 이 브랜치로.";
  return {
    text: `${note}\n\n${text.replace(re, worktree)}`,
    cwd: inside(cwd, live) ? join(worktree, cwd.slice(live.length)) : cwd,
    worktree,
  };
}

/** The deployed branch (`deployBranch` in config.json) of `liveRepo` against what the live checkout has; the lead hears once per change. */
let warned: string | undefined;
export async function liveBranchPass(d: Deps): Promise<string | undefined> {
  const want = configKey(d.store.root, "deployBranch");
  const live = liveRepo(d);
  if (typeof want !== "string" || !want || live === undefined) return undefined;
  const r = await d.exec("git", ["-C", live, "rev-parse", "--abbrev-ref", "HEAD"]);
  const have = r.code === 0 ? r.stdout.trim() : `? (${(r.stderr || r.stdout).trim()})`;
  if (have === want) {
    warned = undefined;
    return undefined;
  }
  if (warned === have) return undefined;
  warned = have;
  const text = `[WATCHDOG] 배포본 ${live} 브랜치가 ${want} 가 아니라 ${have} 다. 레인이 배포본에서 일했을 수 있다: 누가 바꿨는지 보고 ${want} 로 되돌린다.`;
  await tellLead(d, text, "watchdog");
  await d.exec("dori-skill", ["notify", "--level", "now", "--source", "배포본", "--text", text]).catch(() => undefined);
  return text;
}

export const resetLiveBranchWarning = (): void => {
  warned = undefined;
};

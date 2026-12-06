/** Reads of the live checkout the deploy gate makes before it touches anything. */
import type { DeployDeps } from "./deploy-gate.ts";

const short = (sha: string): string => sha.slice(0, 7);

export const rev = async (d: DeployDeps, ref: string): Promise<string> => {
  const r = await d.git(["rev-parse", ref]);
  if (r.code !== 0) throw new Error(`git rev-parse ${ref}: ${r.err}`);
  return r.out.trim();
};

/** The checkout is refused when it is off the deploy branch or has tracked edits; returns why, or undefined when safe. */
export const unsafe = async (d: DeployDeps, branch: string): Promise<string | undefined> => {
  const onR = await d.git(["rev-parse", "--abbrev-ref", "HEAD"]);
  if (onR.code !== 0) throw new Error(`git rev-parse --abbrev-ref HEAD: ${onR.err}`);
  const on = onR.out.trim();
  if (on !== branch) return `브랜치가 ${branch} 가 아니라 ${on}`;
  const st = await d.git(["status", "--porcelain", "--untracked-files=no"]);
  if (st.code !== 0) throw new Error(`git status: ${st.err}`);
  const dirty = st.out.trim();
  return dirty ? `손댄 파일이 있음: ${dirty.split("\n").slice(0, 3).join(", ")}` : undefined;
};

/** Finishes a rollback that died after its reset: install and restart on the old code, and keep the mark if that fails. */
export const finishRollback = async (d: DeployDeps, head: string, branch: string, mark: string): Promise<void> => {
  const rb = d.state.read(mark)?.split(" ");
  if (rb?.length === 2 && rb[0] === head && !(await unsafe(d, branch))) {
    const bad = await d.install();
    const again = [...(bad ? [`옛 코드 패키지 설치 실패: ${bad}`] : []), ...(await d.restart())];
    if (!again.length) d.state.write(mark, "");
    await d.tell(
      again.length
        ? `[배포] 끊겼던 되돌리기를 마치지 못했어요(${again.join(", ")}): 서비스가 시험 안 된 코드일 수 있어요. 확인이 필요해요`
        : `[배포] 끊겼던 되돌리기를 마쳤어요: 서비스를 ${short(head)} 로 다시 띄움`,
    );
  }
};

/** The one-deploy lock, waited for in 30-second steps for up to an hour; undefined when it never came free. */
export const waitForLock = async (d: DeployDeps): Promise<(() => void) | undefined> => {
  let release = d.lock();
  for (let i = 0; !release && i < 120; i++) {
    await d.pause(30_000);
    release = d.lock();
  }
  return release;
};

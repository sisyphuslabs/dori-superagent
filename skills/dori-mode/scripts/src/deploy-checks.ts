/** Reads and judgements the deploy gate makes on the live checkout before and after it touches anything. */
import type { DeployDeps } from "./deploy-gate.ts";
import { NOT_IN_GATE } from "./deploy-tell.ts";
import { type EvalResult, evalLine } from "./live-eval.ts";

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

export type Check = {
  readonly stuck: readonly string[];
  readonly results: readonly EvalResult[];
  readonly broke: string | undefined;
  readonly required: ReadonlySet<string>;
  readonly force: boolean;
  readonly evaluated: boolean;
};

/** What the check found, in the words the owner reads, and whether it proved the new code good. */
export const verdict = (
  c: Check,
  uncovered: string | undefined,
  leftOut: readonly string[],
): { lines: string[]; failed: boolean; unproven: boolean } => {
  const failed = c.broke !== undefined || c.stuck.length > 0 || c.results.some((r) => r.status === "fail");
  const lines = [
    ...c.results.map(evalLine),
    ...c.stuck.map((s) => (s.startsWith("패키지") ? s : `다시 못 띄움: ${s}`)),
    ...(c.broke ? [c.broke] : []),
    ...(leftOut.length ? [`다시 안 띄움(이 맥에 없거나 꺼 둠): ${leftOut.join(", ")}`] : []),
    ...(uncovered ? [`시험이 따로 없는 곳도 바뀜(전체 시험만 통과): ${uncovered}`] : []),
  ];
  const passed = (n: string) => c.results.find((r) => r.name === n)?.status === "pass";
  // No evidence is not a pass: nothing passed at all, or the scenario of a service this change touched was skipped.
  const missed = [...c.required].filter((n) => !NOT_IN_GATE.has(n) && !passed(n));
  const unproven =
    !c.broke && !c.force && c.evaluated && (!c.results.some((r) => r.status === "pass") || missed.length > 0);
  if (unproven)
    lines.push(
      missed.length
        ? `바뀐 곳의 시험이 통과하지 못했어요(${missed.join(", ")}): 새 코드가 도는지 확인 못 함`
        : "시험을 하나도 통과하지 못했어요(전부 건너뜀): 새 코드가 도는지 확인 못 함",
    );
  // Under --force, say plainly what was not verified instead of calling it a pass.
  const unchecked = [...c.required].filter((n) => !passed(n));
  if (c.force && c.evaluated && (unchecked.length || !c.results.some((r) => r.status === "pass")))
    lines.push(
      `--force 로 반영: 확인 못 한 시험 ${unchecked.length ? unchecked.join(", ") : "전부"}(지브 확인으로 갈음)`,
    );
  return { lines, failed, unproven };
};

/** How the kept code was proven; under --force, says plainly what was not. */
export const keptBy = (c: Check): string => {
  if (!c.evaluated) return "시험 생략";
  const proven = [...c.required].every((n) => c.results.find((r) => r.name === n)?.status === "pass");
  return proven && c.results.some((r) => r.status === "pass") ? "시험 통과" : "확인 못 한 채 --force 로";
};

/** Finishes a rollback that died after its reset: install and restart on the old code, and keep the mark if that fails. */
export const finishRollback = async (d: DeployDeps, head: string, branch: string, mark: string): Promise<void> => {
  const rb = d.state.read(mark)?.split(" ");
  if (rb?.length === 2 && rb[0] === head && !(await unsafe(d, branch))) {
    const bad = await d.install();
    const again = [...(bad ? [`옛 코드 패키지 설치 실패: ${bad}`] : []), ...(await d.restart())];
    if (!again.length) d.state.write(mark, "");
    const what = again.length
      ? `끊겼던 되돌리기를 마치지 못했어요(${again.join(", ")}): 서비스가 시험 안 된 코드일 수 있어요. 확인이 필요해요`
      : `끊겼던 되돌리기를 마쳤어요: 서비스를 ${short(head)} 로 다시 띄움`;
    const kind = again.length ? "rollback-failed" : "needs-check";
    await d.tell({ outcome: kind, to: head, text: `[배포] ${what}` });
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

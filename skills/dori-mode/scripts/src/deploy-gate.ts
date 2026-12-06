/**
 * `dori deploy`: bring the live checkout up to the deploy branch only if the live scenarios still pass. The new code is
 * fast-forwarded in, the long-running services are restarted on it, and the live check runs against them; any `fail`
 * puts the previous commit back, restarts again and tells the owner. A tip that failed is not taken again until the
 * branch moves on (or `--force`), so the next deploy does not bounce the same broken code in and out.
 */
import { requiredScenarios, uncoveredFiles } from "./deploy-areas.ts";
import { finishRollback, rev, unsafe, waitForLock } from "./deploy-checks.ts";
import { type EvalResult, evalLine } from "./live-eval.ts";
import type { Ran } from "./run.ts";

export type DeployDeps = {
  /** Runs git in the live checkout. */
  readonly git: (args: readonly string[]) => Promise<Ran>;
  /** Restarts the long-running services; returns the ones that would not restart. */
  readonly restart: () => Promise<readonly string[]>;
  /** Services the last restart left out (not on this Mac, or turned off): shown to the owner, not failed. */
  readonly leftOut?: () => readonly string[];
  /** Waits for the restarted services to come up before they are asked anything. */
  readonly settle: () => Promise<void>;
  readonly evaluate: () => Promise<readonly EvalResult[]>;
  readonly tell: (text: string) => Promise<void>;
  readonly state: {
    readonly read: (name: string) => string | undefined;
    readonly write: (name: string, v: string) => void;
  };
  /** Installs the checkout's packages (a merge can change the lockfile); returns why it failed, or undefined. */
  readonly install: () => Promise<string | undefined>;
  /** Waits between tries for a lock another deploy holds. */
  readonly pause: (ms: number) => Promise<void>;
  /** Takes the one-deploy-at-a-time lock; undefined when another deploy holds it. */
  readonly lock: () => (() => void) | undefined;
};

export type DeployOutcome =
  | "nothing"
  | "busy"
  | "unsafe"
  | "blocked"
  | "not-ff"
  | "deployed"
  | "rolled-back"
  | "rollback-failed"
  | "needs-check";
export type DeployResult = {
  readonly outcome: DeployOutcome;
  readonly from: string;
  readonly to: string;
  readonly lines: readonly string[];
};

const BLOCKED = "deploy-blocked";
const short = (sha: string): string => sha.slice(0, 7);

type DeployOptions = {
  readonly remote: string;
  readonly branch: string;
  readonly force?: boolean;
  readonly evaluate?: boolean;
};

/** Written right after the fast-forward and cleared when the check is over: a run killed in between is resumed next time. */
const PENDING = "deploy-pending";
/** Set before a rollback's reset, cleared once the services run the old code again. */
const ROLLBACK = "deploy-rollback";
/** Scenarios the gate does not run yet; a change that needs one is not deployed without the owner's `--force`. */
const NOT_IN_GATE: ReadonlySet<string> = new Set(["디코도리", "사파리 확장"]);
const UNCOVERED = "deploy-uncovered";

export const deploy = async (d: DeployDeps, o: DeployOptions): Promise<DeployResult> => {
  // A deploy started while another runs waits its turn (up to an hour), then takes the branch tip itself.
  const release = await waitForLock(d);
  if (!release) {
    await d.tell(
      "[배포] 다른 배포가 한 시간 넘게 끝나지 않아 이번 것은 반영하지 못했어요: dori-skill deploy --background 를 다시 돌려 주세요",
    );
    return { outcome: "busy", from: "", to: "", lines: ["다른 배포가 돌고 있어요"] };
  }
  try {
    return await gated(d, o);
  } finally {
    release();
  }
};

const gated = async (d: DeployDeps, o: DeployOptions): Promise<DeployResult> => {
  d.state.write(UNCOVERED, "");
  const head = await rev(d, "HEAD");
  // A rollback that died after its reset left the old code checked out but the services on the failed code.
  await finishRollback(d, head, o.branch, ROLLBACK);
  const pending = d.state.read(PENDING)?.split(" ");
  // The live checkout must sit on the deploy branch with no tracked edits: a merge would move another branch, and a
  // rollback would throw the edits away. Refuse and say why instead, naming untested code if a dead run left some.
  const why = await unsafe(d, o.branch);
  if (why) {
    const untested =
      pending?.length === 2 && pending[1] === head ? ` — 그리고 ${short(head)} 는 시험이 안 끝난 코드예요` : "";
    await d.tell(`[배포] 배포본을 건드리지 않았어요: ${why}${untested}`);
    return { outcome: "unsafe", from: head, to: head, lines: [why] };
  }
  // A run that died after the fast-forward left untested code in: check it now, against the commit it replaced.
  // Also when the checkout moved on since: what is checked out now replaced the recorded base and was never checked.
  if (pending?.length === 2 && pending[0] && pending[0] !== head) {
    const was = (await d.git(["diff", "--name-only", pending[0], head])).out.split("\n").filter(Boolean);
    return await keepOrRollBack(d, o, pending[0], head, requiredScenarios(was));
  }
  const fetched = await d.git(["fetch", "-q", o.remote, o.branch]);
  if (fetched.code !== 0) throw new Error(`git fetch: ${fetched.err}`);
  const to = await rev(d, `${o.remote}/${o.branch}`);
  const done = (outcome: DeployOutcome, lines: readonly string[] = []): DeployResult => ({
    outcome,
    from: head,
    to,
    lines,
  });
  if (to === head) {
    await d.tell(`[배포] 받을 새 코드가 없어요(배포본이 이미 ${short(head)})`);
    return done("nothing");
  }
  if (!o.force && d.state.read(BLOCKED) === to) {
    await d.tell(`[배포] ${short(to)} 는 전에 시험에 떨어져 되돌린 코드라 받지 않았어요(고친 커밋이 오거나 --force)`);
    return done("blocked", [`${short(to)} 는 전에 시험에 떨어져 되돌린 코드예요`]);
  }
  // The same code under another commit id (a rebase or squash): nothing to take.
  if ((await d.git(["diff", "--quiet", head, to])).code === 0) {
    await d.tell(`[배포] 받을 새 코드가 없어요(${short(to)} 는 배포본 ${short(head)} 와 내용이 같음)`);
    return done("nothing");
  }
  // A commit made in the live checkout itself would make the merge a no-op, testing code nobody deployed.
  const behind = await d.git(["merge-base", "--is-ancestor", "HEAD", `${o.remote}/${o.branch}`]);
  if (behind.code !== 0) {
    const why = `배포본에 ${o.remote}/${o.branch} 에 없는 커밋이 있음(${short(head)})`;
    await d.tell(`[배포] 배포본을 건드리지 않았어요: ${why}`);
    return done("unsafe", [why]);
  }
  const files = (await d.git(["diff", "--name-only", head, to])).out.split("\n").filter(Boolean);
  const needs = [...requiredScenarios(files)].filter((n) => NOT_IN_GATE.has(n));
  if (needs.length && !o.force) {
    const why = `${needs.join(", ")} 쪽 코드가 바뀌었는데 자동 시험이 아직 없어요`;
    await d.tell(
      `[배포] ${short(to)} 를 받지 않았어요: ${why}. 직접 확인하고 dori-skill deploy --background --force 로 반영해 주세요`,
    );
    return done("needs-check", [why]);
  }
  // Marked before the merge: a run that dies anywhere after it leaves code the next run must still check.
  d.state.write(PENDING, `${head} ${to}`);
  // The commit checked above, not whatever the branch points at a moment later.
  const ff = await d.git(["merge", "--ff-only", to]);
  if (ff.code !== 0) {
    d.state.write(PENDING, "");
    await d.tell(`[배포] ${short(head)} → ${short(to)} 를 못 받았어요(앞으로 감기 안 됨): ${ff.err.slice(0, 160)}`);
    return done("not-ff", [ff.err]);
  }
  const loose = uncoveredFiles(files);
  if (loose.length)
    d.state.write(UNCOVERED, loose.slice(0, 6).join(", ") + (loose.length > 6 ? ` 외 ${loose.length - 6}개` : ""));
  return await keepOrRollBack(d, o, head, to, requiredScenarios(files));
};

/** Restarts on `to`, runs the check, and keeps `to` only if it passes; otherwise `from` comes back. */
const keepOrRollBack = async (
  d: DeployDeps,
  o: DeployOptions,
  from: string,
  to: string,
  required: ReadonlySet<string> = new Set(),
): Promise<DeployResult> => {
  const done = (outcome: DeployOutcome, lines: readonly string[] = []): DeployResult => {
    d.state.write(PENDING, "");
    return { outcome, from, to, lines };
  };
  let stuck: readonly string[] = [];
  let results: readonly EvalResult[] = [];
  let broke: string | undefined;
  // Once the new code is in, nothing may skip the rollback: an error in the check is a failed check.
  try {
    // Packages that will not install mean the new code cannot load: roll back now, without restarting onto it.
    const installed = await d.install();
    stuck = installed ? [`패키지 설치 실패: ${installed}`] : await d.restart();
    if (!installed && o.evaluate !== false) {
      await d.settle();
      results = await d.evaluate();
    }
  } catch (e) {
    broke = `시험 중 오류: ${e instanceof Error ? e.message : String(e)}`.slice(0, 200);
  }
  const skipped = [...(d.leftOut?.() ?? [])];
  const lines = [
    ...results.map(evalLine),
    ...stuck.map((s) => (s.startsWith("패키지") ? s : `다시 못 띄움: ${s}`)),
    ...(broke ? [broke] : []),
    ...(skipped.length ? [`다시 안 띄움(이 맥에 없거나 꺼 둠): ${skipped.join(", ")}`] : []),
    ...(d.state.read(UNCOVERED) ? [`시험이 따로 없는 곳도 바뀜(전체 시험만 통과): ${d.state.read(UNCOVERED)}`] : []),
  ];
  // No evidence is not a pass: nothing passed at all, or the scenario of a service this change touched was skipped.
  const missed = [...required].filter(
    (n) => !NOT_IN_GATE.has(n) && results.find((r) => r.name === n)?.status !== "pass",
  );
  const unproven =
    !broke && !o.force && o.evaluate !== false && (!results.some((r) => r.status === "pass") || missed.length > 0);
  if (unproven)
    lines.push(
      missed.length
        ? `바뀐 곳의 시험이 통과하지 못했어요(${missed.join(", ")}): 새 코드가 도는지 확인 못 함`
        : "시험을 하나도 통과하지 못했어요(전부 건너뜀): 새 코드가 도는지 확인 못 함",
    );
  const failed = broke !== undefined || stuck.length > 0 || results.some((r) => r.status === "fail");
  // Under --force, say plainly what was not verified instead of calling it a pass.
  const unchecked = [...required].filter((n) => results.find((r) => r.name === n)?.status !== "pass");
  const nonePassed = !results.some((r) => r.status === "pass");
  if (o.force && o.evaluate !== false && (unchecked.length || nonePassed))
    lines.push(
      `--force 로 반영: 확인 못 한 시험 ${unchecked.length ? unchecked.join(", ") : "전부"}(지브 확인으로 갈음)`,
    );
  if (!failed && !unproven) {
    const verified = o.evaluate !== false && !unchecked.length && !nonePassed;
    const how = o.evaluate === false ? "시험 생략" : verified ? "시험 통과" : "확인 못 한 채 --force 로";
    await d.tell(`[배포] ${short(from)} → ${short(to)} 반영, ${how}${lines.length ? `\n${lines.join("\n")}` : ""}`);
    return done("deployed", lines);
  }
  // Put the old code back only if nobody moved the checkout or edited it meanwhile; otherwise leave it and say so.
  const now = await rev(d, "HEAD").catch((e: unknown) => `? (${e instanceof Error ? e.message : String(e)})`);
  const touched =
    now === to
      ? await unsafe(d, o.branch).catch((e: unknown) => `확인 실패: ${e instanceof Error ? e.message : String(e)}`)
      : `지금 ${short(now)}`;
  // A tip that could only not be verified is not blocked: the same commit is tried again next time.
  if (!touched && failed) d.state.write(BLOCKED, to);
  if (!touched) d.state.write(ROLLBACK, `${from} ${to}`);
  const back = touched ? undefined : await d.git(["reset", "--hard", from]);
  if (!back || back.code !== 0) {
    d.state.write(ROLLBACK, "");
    await d.tell(
      `[배포] ${short(to)} 시험 실패, 그런데 되돌리지 못했어요(${touched ?? back?.err.slice(0, 120)}). 확인이 필요해요\n${lines.join("\n")}`,
    );
    if (failed) d.state.write(BLOCKED, to);
    const result = done("rollback-failed", lines);
    // The services run code that did not pass: the next deploy checks what is checked out then, instead of "nothing new".
    if (/^[0-9a-f]{7,40}$/.test(now)) d.state.write(PENDING, `${from} ${now}`);
    return result;
  }
  const reinstalled = await d.install();
  const again = [...(reinstalled ? [`옛 코드 패키지 설치 실패: ${reinstalled}`] : []), ...(await d.restart())];
  if (!again.length) d.state.write(ROLLBACK, "");
  const left = again.length ? ` (다시 못 띄운 것: ${again.join(", ")})` : "";
  const what = failed ? "시험 실패" : "확인 못 함(그 시험이 돌 수 있을 때 다시 배포하거나, 직접 확인했으면 --force)";
  await d.tell(`[배포] ${short(to)} ${what} → ${short(from)} 로 되돌렸어요${left}\n${lines.join("\n")}`);
  return done("rolled-back", lines);
};

/**
 * Which live scenarios a change must pass: a commit that touches one service is proven by that service's scenario,
 * not by an unrelated one that happened to pass. Paths are repository-relative, as `git diff --name-only` prints them.
 */
const AREAS: readonly { readonly scenario: string; readonly paths: RegExp }[] = [
  { scenario: "디코도리", paths: /messenger\/discord/ },
  { scenario: "도리톡", paths: /doritalk/ },
  { scenario: "도리 손", paths: /browser-bridge|cli-browser/ },
  // The deploy does not rebuild the Safari extension (safari-ext/build.sh is by hand), so the running hand would be the
  // old one: such a change needs the owner's check like the Discord path.
  { scenario: "사파리 확장", paths: /safari-ext\// },
  { scenario: "맥손 머리", paths: /[/-]mac[.-]|deploy-restart\.ts$|cli-eval\.ts$/ },
];

export const requiredScenarios = (files: readonly string[]): Set<string> =>
  new Set(AREAS.filter((a) => files.some((f) => a.paths.test(f))).map((a) => a.scenario));

/** Changed source files no scenario covers: deployed on the general check, and named so nobody reads it as proven. */
export const uncoveredFiles = (files: readonly string[]): string[] =>
  files.filter((f) => /\.(ts|js|mjs)$/.test(f) && !/\btest\//.test(f) && !AREAS.some((a) => a.paths.test(f)));

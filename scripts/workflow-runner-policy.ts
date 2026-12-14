// dori-superagent's half of scripts/check-workflow-runners.ts: which secrets are keys, and every reasoned exception.
// This repository is public: a job that a fork PR can trigger picks our runner only behind a same-repository check
// and falls back to a GitHub-hosted runner for forks.
import type { RunnerPolicy } from "./check-workflow-runners.ts";

export const POLICY: RunnerPolicy = {
  public: true,
  keySecrets: [],
  plainSecrets: {},
  keyWriteScopes: [],
  keyJobsOffHosted: {},
  hostedJobs: {
    "cla-request.yml#request":
      "runs from every PR, forks included, with no permissions, no secrets and no checkout; one echo step whose completion starts cla.yml",
    "cla.yml#cla":
      "CLA bookkeeping for fork PRs (workflow_run, issue_comment) with the repository's own token; github-script only, it never checks out PR code",
  },
};

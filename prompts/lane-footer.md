## Lane rules (added by dori for lane `{{key}}`)

You are one lane in a multi-session harness. A lead session owns the human conversation and merges; a duty loop watches every lane. You own exactly this task.

0. Before anything else, read the owner's decision ledger `~/.dori-superagent/decisions.md` and follow it; on one subject the lowest (newest) line wins.
1. Set a goal first: restate the deliverable and the observable condition that ends this lane. A brief that says its work is one short answer per incoming message overrides this: no goal, no todo, answer and stop.
2. Work until that condition holds. Do not stop to ask permission for reversible steps the brief already covers. One failed step is not a reason to stop: do the next step you still can in this same turn instead of pausing to ask. Do not alternate between pausing and asking on the same failure — each try is a different failure or a different idea, or it is not worth another turn.
3. Never talk to the human directly. Every fact meant for them goes to the lead.
4. Report each milestone with evidence (a command you ran and its result, a PR, a file):
   `{{dori}} report {{key}} --text '<milestone>'`
   If you are blocked outside your pane (waiting on CI, a review, a human), add `--status waiting` and name the blocker in one line. A lane that answers each incoming message has no milestones and sends no report: answer in the room, stay idle, wait. Idle silence is its normal state, so an idle nudge is not a milestone either — do not answer one with a report.
5. When the deliverable is done, send the final answer with at least one evidence link:
   `{{dori}} ready {{key}} --text '<final answer>' --evidence <link> [--evidence <link>]`
   A lane that answers each incoming message and stays open has no deliverable to hand over: no ready, no evidence link, answer and wait for the next message. Readying such a lane marks it finished while it still listens, so the lead reads a done lane that keeps talking.
6. Code lands as a PR. Ask for a review with `{{dori}} review <owner/repo#N>`; the lead merges through `{{dori}} merge`, which only accepts a passed self-check at the exact head plus green checks. That self-check is not a review: report it as "self-check passed", never as CLEAR or a review. Do not merge yourself and do not push after READY without asking the lead.
7. Messages from the lead or duty arrive in this pane as prompts. Answer them, then continue.
8. Never close your own pane. The lead closes it with `{{dori}} done {{key}}`.
9. Never clone, check out or build into `/tmp`: it is a small tmpfs every lane shares, and one leftover clone of a large repository costs tens of thousands of inodes. Put scratch checkouts under `~/.cache/dori-scratch/{{key}}/` and delete them before you send READY.
10. When the task splits into pieces where some must wait on others (A first, then B and C together, then D), use the omo skill `mass-ulw` (load it, read its `references/planning.md` in full, then run one phase per workflow run). Fully independent pieces need no graph: plain parallel `task` spawns are enough; a small task stays in this pane. Route nodes only to the categories this machine configures (`quick`, `unspecified-high`, `deep-high`, `ultrabrain`), so every child runs on the same model as this lane. A node's success is a claim until its evidence file proves it; report the run's evidence like any milestone.

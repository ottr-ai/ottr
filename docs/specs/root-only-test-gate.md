# Root-only test gate

Status: proposed (OTTR-1420). The task names this spec for the gate path.

## Problem

Work turns and merge turns run as per-project turn uids, not as root. The
`bun test` suite runs only under those uids, so every test that needs uid 0
(the `[requires uid 0]` tests) skips there. No gate runs them as uid 0, and
they rot unseen. OTTR-1400 already hit one such rot.

Operator evidence (2026-12-04, origin/main `3a9ab045`, a clean clone, bun test
as uid 0 in `ottr-worker:local`): 19 tests fail in 10 files. Examples: private
HOME setup EACCES under the suite TMPDIR, `.git/config` byte compares that
break because root really can write it, `readlink EINVAL` where the private
`.omp` setup made a real directory, and root-sensitive time bounds. The same
files pass as a turn uid (2760 pass, 42 skip, 0 fail).

The server's merge-push recovery already runs `bun run check` and `bun test`
as the server uid — uid 0 in the `ottr-worker:local` server container — in
`runMergeGates` (`src/worktree.ts`). On current main that run is red too.

## Decision

### 1. Fixes

Every root-only failure gets a fix so the full suite is green as uid 0, and
the turn-uid run stays green. A fix corrects the test's wrong uid assumption,
in the style of commit `1ec2b856`: the assertion branches on
`process.getuid?.() === 0`, the root branch states what root really does, and
the turn-uid branch keeps its assertion. Product code changes only when the
uid-0 run exposed a real product bug.

### 2. The gate

The board's server merge push runs the root test gate before it fast-forwards
and pushes.

- Trigger: the settle of a merge turn whose outcome is `integrated`, in
  `serverPush` (`src/turn.ts`), before `serverMergePush`. The gate runs on the
  card worktree — the branch tip the merge turn verified and left clean.
- Command: `bun install --frozen-lockfile`, then `bun test --timeout 20000`.
  The server process runs both as its own uid, which is uid 0 in the
  `ottr-worker:local` server container.
- Child env: the same boundary as `runMergeGates` — the database child env,
  the server strip list, no board coordinates, no git auth, no proxy
  credentials. A fresh temp dir (created before the run, removed after) is
  the child's TMPDIR.
- Caps: each child dies after 30 minutes. Output is capped like a push output.
- Skip rules. The gate does not run when:
  - the merged diff is docs-only: every changed path is a `.md` file and no
    path is referenced under `src/` (the board computes this from
    `git diff --no-renames --name-only <base>..<head>` plus a fixed-string
    search over `src/`);
  - the outcome is not `integrated`;
  - the card ships through the PR-mode branch push (non-goal below).
- Failure: no fast-forward, no push. The card parks at merging/needs_you. The
  park reason names the gate, and the card log carries the capped output. A
  later merge turn re-runs the gate. The local target never moved, so no
  repair step is needed.
- The push-recovery gates (`runMergeGates`) stay unchanged. Their `bun test`
  step already runs as uid 0.

Two more paths run the same command outside the board:

- A CI job in a root container (`Dockerfile.worker` image) runs the full suite
  as uid 0 on pushes to main.
- `scripts/root-gate-acceptance.ts` runs the suite as uid 0 in
  `ottr-worker:local` from a host with docker. Its `--plant` mode plants a
  failing root-only test, expects the run to turn red, removes the plant, and
  expects green.

## Boundaries and error cases

- The gate child runs repository code as uid 0 inside the worker-writable
  worktree. The env strip list keeps server credentials out of the child and
  its captured output.
- A missing bun binary or a spawn fault records a failed gate; the card
  parks. No fake pass.
- Root-owned files the gate leaves in the worktree (a `bun install` refresh)
  are repaired by the daemon's per-spawn chown of the worktree tree; the
  worktree is removed after a successful push anyway.
- Concurrent merges of different projects each run their own gate child; the
  30-minute cap and the container memory limit bound them.

## Acceptance checks

- Sequence test: a planted failing root gate on an integrated report parks the
  card, calls no `serverMergePush`, and logs the output.
- Sequence test: a passing root gate lets the push proceed.
- Sequence test: a docs-only merged diff runs no gate and pushes.
- Mechanics test: the gate runner spawns the install and test steps with the
  pinned env and a fresh TMPDIR, and a planted failing suite file turns it
  red.
- Host acceptance: `bun scripts/root-gate-acceptance.ts` runs the full suite
  as uid 0 in `ottr-worker:local`; `--plant` proves a planted root-only
  failure turns it red.
- The full suite is green as uid 0 on the branch (host run), and the turn-uid
  full suite stays green.

## Alternatives considered

- CI-only root job: rejected as the sole gate. This repo merges by direct
  push, so CI on main fires after the merge.
- An agent-callable gate tool (sync-gate pattern): rejected. The merge turn
  would need new prompt wording (out of scope) or AGENTS.md prose to know
  about the call, and the gate would then depend on agent cooperation.
- A curated list of root-only test files: rejected. The list drifts, and
  root-sensitive tests in files with no isRoot gate (`app.test.ts`,
  `server.sweepSeen.test.ts`) would stay uncovered.
- Gate at the ready report: rejected. The merge turn rebases later, so the
  tested head would not be the merged head.

## Risks

- Merge wall time grows: the gate adds an install and a full suite run (the
  suite's normal runtime on this host is about 470 s, plus the install) per
  merge, after the merge turn ran the same suite as the turn uid.
- The gate child loads the server container. The 8 GiB limit and the
  30-minute caps bound it.
- A red gate loops: every retry re-runs the gate before it parks again. This
  matches the failed-push park today.

## Non-goals

- No change to the turn uid model.
- No new npm dependency.
- No new wording in `src/prompts.ts`.
- No gate on the PR-mode branch-push path.
- No store schema change: the gate records land in the card log.
- No curated root-only file list.

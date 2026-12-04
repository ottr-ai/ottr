# Root-only test gate

Status: revised (OTTR-1420, pre-merge check send-back 1). The first revision ran
the gate as a server-side merge-push step; the pre-merge check rejected that
shape on the privilege boundary, and this revision replaces it.

## Problem

Work turns and merge turns run as per-project turn uids, not as root. The
`bun test` suite runs only under those uids, so every test that needs uid 0
(the `[requires uid 0]` tests) skips there. No gate runs them as uid 0, and
they rot unseen. OTTR-1400 already hit one such rot.

Operator evidence (2026-12-04, origin/main `3a9ab045`, a clean clone, bun test
as uid 0 in `ottr-worker:local`): 19 tests fail in 10 files. The same files
pass as a turn uid (2760 pass, 42 skip, 0 fail), because the root-gated tests
skip there. The server's merge-push recovery already runs `bun test` as the
server uid in `runMergeGates` (`src/worktree.ts`), so the same failures sit on
that path too.

## Decision

### 1. Fixes

Every root-only failure gets a fix so the full suite is green as uid 0, and
the turn-uid run stays green. A fix corrects the test's wrong uid assumption,
in the style of commit `1ec2b856`: the assertion branches on
`process.getuid?.() === 0`, the root branch states what root really does, and
the turn-uid branch keeps its assertion. Product code changes only when the
uid-0 run exposed a real product bug.

### 2. The gate: CI in a root container, plus a host acceptance script

The uid-0 suite gate is a CI job, not a board step.

- `ci.yml` gains a `root-tests` job. It builds the `Dockerfile.worker` image
  and runs `bun install --frozen-lockfile && bun test --timeout 20000` as the
  image's default user — uid 0 — inside that disposable container, with only
  the repo checkout mounted. The job runs on every push to main and on every
  pull request, so a PR-mode card sees the root suite before GitHub merges it.
- `scripts/root-gate-acceptance.ts` runs the same suite as uid 0 in
  `ottr-worker:local` from a host with docker, against a throwaway clone. Its
  `--plant` mode plants a failing `[requires uid 0]` test, expects the run to
  turn red, removes the plant, and expects green.
- A red root run reaches the agent without an operator: the board's CI watch
  already reopens the card that owns a failed run with the failed steps' log,
  and the fix ships through the normal merge flow.

The board itself never executes worktree code as root:

- The pre-merge check rejected the first revision's server-side hook: the gate
  ran worktree code as uid 0 inside the server container, which reaches
  `board-config` (the board's git and gh config and its omp agent dir),
  `ottr-state` (the server-only task data and ssh keys), the shared agent
  layer home, and the shared oauth and agent.db mounts. Environment filtering
  does not bound filesystem access, so a planted test could read server
  credentials or write the trusted agent layer (R5-1).
- The merge push keeps its existing contract: it works without the card
  worktree (the merge agent may remove it), falling back to the branch tip in
  the main repo. No gate may add a worktree requirement to that path.
- The push-recovery gates (`runMergeGates`) already run `bun run check` and
  `bun test` as the server uid on the rebased branch in the main checkout.
  They stay unchanged; their reach is the standing design, not a new gate.

## Boundaries and error cases

- The CI job runs repository code as uid 0 in a container that mounts only the
  checkout. No server credential, task store, or agent-layer path is reachable
  from it.
- The host script clones the branch into a temp dir before the run, so the
  source checkout never gains root-owned install output, and removes the
  clone afterwards.
- The CI job has no database service: the PostgreSQL tests skip, matching the
  operator's uid-0 evidence run.

## Acceptance checks

- The `root-tests` CI job exists and runs the full suite as uid 0 in a
  disposable container on every push to main and every pull request.
- The host acceptance script runs the suite as uid 0 in `ottr-worker:local`;
  `--plant` proves a planted root-only failure turns the run red and that
  removing it turns the run green.
- The full suite is green as uid 0 on the branch (CI run on the pushed
  branch, plus the host run), and the turn-uid full suite stays green.
- The merge push path works without a card worktree: the worktree-optional
  tests of `src/worktree.test.ts` keep passing unchanged.

## Alternatives considered

- Server-side gate step at the merge push (first revision): rejected by the
  pre-merge check. Running worktree code as uid 0 inside the server container
  crosses the R5-1 planted-config boundary; see above.
- Worker-daemon root-run endpoint: rejected. A worker container mounts the
  shared agent-layer home and the shared oauth and agent.db mounts, so root
  worktree code there reads provider tokens and writes the layer other
  projects' turns load — the same boundary, plus a cross-project surface.
- Gate through the microVM runner: deferred. The runner is optional
  (`OTTR_VM_RUNNER_URL` empty on classic deployments) and needs KVM on the
  host; a merge gate that only exists when an optional service is on cannot
  carry "red before the merge" for this stack. Revisit when microVM mode is
  the default.
- Push a disposable branch and wait for CI before pushing main: rejected for
  now. It adds a CI round trip and a status-poll dependency to every merge;
  revisit if direct-push merges need a hard pre-merge root gate.

## Risks

- For this repo's direct-push flow, the CI gate is red after the merge, not
  before. The compensation is automatic: the CI watch reopens the owning card
  with the failed log, so a new root-only failure loops back to a work turn
  without an operator. PR-mode cards and the host script keep a pre-merge
  path.
- CI minutes: the root job builds the image and runs the full suite on every
  push.
- The root-only rot this card fixes can still reach a release if CI is not
  watched; releases cut from red main take the standing release review gates.

## Non-goals

- No change to the turn uid model.
- No new npm dependency.
- No new wording in `src/prompts.ts`.
- No board-side execution of worktree code as root.
- No store schema change.
- No curated root-only file list.

# Root-only test gate

Status: revised (OTTR-1420, pre-merge check send-back 2). The first revision ran
the gate as a server-side merge-push step; the check rejected it on the
privilege boundary. The second revision delegated the run to CI and a host
script; the check rejected the delegation as promised evidence with no
pre-merge gate. This revision makes the board produce the run itself, before
the merge, inside the disposable microVM runner.

## Problem

Work turns and merge turns run as per-project turn uids, not as root. The
`bun test` suite runs only under those uids, so every test that needs uid 0
(the `[requires uid 0]` tests) skips there. No gate ran them as uid 0, and
they rot unseen: the operator's uid-0 run of origin/main `3a9ab045` in
`ottr-worker:local` failed 19 tests in 10 files, while the same files passed
as a turn uid.

## The shared premise, and why it was replaced

Both earlier revisions shared one premise: this work container cannot execute
as uid 0, so the uid-0 run must be delegated to an environment the turn cannot
reach (a host script, CI on push), and its evidence can be promised in the
report. The check disproved that premise twice: a promised run produces no
evidence (blocker "incomplete-root-acceptance", repeated), and a post-push CI
run does not gate a direct-push merge (blocker "post-merge-gate"). The
premise's container claim is true — sudo, docker, user namespaces (seccomp:
`unshare -Ur` → Operation not permitted), setuid `su`, and the sandbox route
for work runs are all closed here — but the conclusion does not follow: the
board itself can produce the run, because the microVM runner this deployment
runs already executes caller-shaped jobs inside a disposable Firecracker VM.

## Decision

### 1. Fixes

Every root-only failure gets a fix so the full suite is green as uid 0, and
the turn-uid run stays green. A fix corrects the test's wrong uid assumption,
in the style of commit `1ec2b856`: the assertion branches on
`process.getuid?.() === 0`, the root branch states what root really does, and
the turn-uid branch keeps its assertion. Product code changes only when the
uid-0 run exposed a real product bug.

### 2. The gate: the merge push dispatches a guest-root VM run

At the settle of an `integrated` merge report, before the board's
fast-forward and push (`serverPush`, `src/turn.ts`), the server dispatches the
root test gate (`src/rootTestGate.ts`) through the validation runner
(`runSandboxJob`, `src/sandboxRun.ts`):

- The job runs `bun test --timeout 60000` over the gate's file list, as guest
  uid 0, inside the disposable VM: one job for the uid-fixture files, one for
  the heavier ones (the guest cap is 600 s per job).
- The packed tree is the branch tip: `git archive HEAD` of the card worktree,
  falling back to `git archive refs/heads/<branch>` in the main repo when the
  merge agent removed the worktree — the same worktree-optional contract the
  push itself honors. A red or non-root job result never falls through to the
  other pack candidate; only a pack failure does.
- The guest job is rooted by a new `asRoot` job flag: the guest wrapper skips
  its `setpriv` drop and runs the job as the guest's uid 0. The containment
  does not move: the VM mounts only the packed target, the scratch and the
  result drive, the cgroup, time, output and file-size limits stay, and the
  guest agent writes the result after the job exits, so the job cannot forge
  it. The flag is composable only by the board's own code — a sandbox route
  body carries no such field, so agent-requested validation jobs still run as
  the job user (`nobody`), unchanged from the audited mode.
- A red job parks the card at merging/needs_you with the capped failing
  output in the card log; nothing is fast-forwarded or pushed. A job that
  answers without the root marker (an older runner or guest) fails the gate
  closed. When no VM runner is configured (`OTTR_VM_RUNNER_URL` unset), the
  gate logs the skip loudly and the merge proceeds — today's behavior, named
  in the log rather than silent.
- The gate's file list is drift-guarded: `scripts/check-root-test-list.ts`
  (in `bun run check`) fails when a test file carrying a root-gated test (the
  `[requires uid 0]` marker, an `isRoot`/`getuid` gate) is neither in the
  gate's lists nor excluded with a recorded reason.

The CI `Root suite (uid 0)` job stays as a backstop: it runs the full suite as
uid 0 in the worker image on every push, and the CI watch reopens the owning
card on red. `scripts/root-gate-acceptance.ts` stays for the operator: the
same suite as uid 0 in `ottr-worker:local` against a throwaway clone, with
`--plant` proving a planted root-only failure turns the run red.

## Boundaries and error cases

- The gate child runs repository code as guest uid 0 inside Firecracker: no
  server credential, task store, agent-layer path, or host filesystem is
  reachable from the guest. The server process never executes worktree code.
- A runner-unreachable error, an invalid result, a failed guest control, a
  missing root marker, a timeout, and a red exit all fail the gate; only the
  absent-runner configuration skips it, with a card-log line.
- The gate serializes nothing by itself: the settle awaits one dispatch per
  merge, bounded by the runner's job cap plus boot slack.
- A runner or guest older than the server answers without the root marker, and
  the gate fails closed on it. The stack deploys the server and the runner
  from one image, so the window exists only for a partial manual restart.
- The merge turn re-pushes after a red gate only through a new settle, which
  re-runs the gate first.

## Acceptance checks

- Sequence tests (`src/turn.test.ts`): a red gate parks the card and calls no
  push, logging the failing output; a passing gate logs the produced-run line
  and the push goes out; a no-runner gate logs the loud skip and the push goes
  out; the gate receives the worktree, main checkout and branch so it can pack
  the branch without the worktree.
- Dispatch tests (`src/rootTestGate.test.ts`): the pack falls back from the
  worktree to the main repo's branch ref; a red job does not fall through;
  the no-runner skip; a guest without the root marker fails closed; a
  timed-out job fails; both job groups carry the identity prelude and their
  own file lists.
- Drift test (`scripts/check-root-test-list.test.ts`): an unlisted root-gated
  file fails the check; a listed or reason-excluded file passes.
- The full suite stays green as a turn uid, and the first merge after this
  card lands produces the branch's uid-0 run through the gate itself (a red
  run blocks that merge); CI repeats the run on every later push, and the
  host script can run it on demand.

## Alternatives considered

- Server-side gate step in the server container: rejected by the first check.
  Worktree code as uid 0 inside the server container reaches the board's
  pinned config, the server-only task data and ssh keys, the shared agent
  layer, and the oauth and agent.db mounts; environment filtering does not
  bound filesystem access (R5-1).
- CI-only root job: rejected by the second check. It fires after a direct
  push, so the direct-push path had no pre-merge gate.
- Host acceptance script alone: rejected by the second check. Commands for a
  future host run are promises, not produced evidence.
- Worker-daemon root-run endpoint: rejected. A worker container mounts the
  shared agent-layer home and the shared oauth and agent.db mounts; root
  worktree code there reads provider tokens and writes the layer other
  projects' turns load.
- Push a branch and wait for CI before pushing main: rejected as the primary
  gate. It adds a CI round trip, a status-poll dependency, and branch cleanup
  to every merge; the VM gate produces the same red-before-push without
  leaving the host. Revisit if a deployment runs neither the runner nor CI.

## Risks

- The gate adds two validation jobs (the runner boots a VM per job) to every
  merge — minutes of wall time, bounded by the runner's caps.
- The gate's file list is a curated subset: the guest's 600 s job cap cannot
  hold the whole suite. The drift check keeps every root-gated file in the
  subset or on the recorded exclusion list; root-sensitive-but-not-gated files
  (recorded exclusions) rely on the turn-uid gates and the CI backstop.
- Deployments without the runner keep today's gap; every such merge logs the
  skip on the card. This deployment runs the runner.
- The `asRoot` flag widens what a board-composed job can do inside the guest.
  The route bodies cannot set it, the guest mounts nothing of the host, and
  the result integrity is the guest agent's post-exit write.

## Non-goals

- No change to the turn uid model.
- No new npm dependency.
- No new wording in `src/prompts.ts`.
- No board-side execution of worktree code outside the VM.
- No store schema change.
- No agent-facing sandbox surface change: route bodies carry no `asRoot`.

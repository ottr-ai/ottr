# Root-only test gate

Status: revised (OTTR-1420, pre-merge check send-back 3). Three revisions:
the first ran the gate inside the server container (rejected on the R5-1
privilege boundary); the second delegated the run to CI and a host script
(rejected as promised evidence with no pre-merge gate); the third dispatched
guest-root VM jobs but left fail-open paths, an unsealed archive, a
cross-project scope, and untrusted result evidence (this revision replaces
it).

## Problem

Work turns and merge turns run as per-project turn uids, not as root. The
`bun test` suite runs only under those uids, so every test that needs uid 0
(the `[requires uid 0]` tests) skips there. No gate ran them as uid 0, and
they rot unseen: the operator's uid-0 run of origin/main `3a9ab045` in
`ottr-worker:local` failed 19 tests in 10 files, while the same files passed
as a turn uid.

## The shared premise, and why it was replaced

The revisions shared one premise: the board-side VM dispatch is the
containment and the enforcement, so its edges may fail open (a missing runner,
a removed worktree, other projects) and its result may be taken at face value,
and coverage exclusions with reasons are enough. Send-back 3 disproved every
leg: a no-runner skip is a merge with no uid-0 run; the worktree fallback
tested the destination branch with mismatched dependencies; the guest-root
job could forge the result device and raise its own process cap; the global
hook applied ottr's file list to every project; the deployed server (built
from the image) runs none of this code until the merged main deploys; and a
coverage exclusion left the OTTR-1353 root fixture outside the gate.

The replaced design keeps the one sound leg — the disposable Firecracker VM is
the containment for worktree code that must run as uid 0 — and makes
everything around it fail-safe:

- **Fail closed, everywhere.** A missing runner, a missing card worktree, a
  pack failure, a runner error, a failed guest control, a guest without the
  root marker, a timeout, and a non-zero exit without a failed test all park
  the card at merging/needs_you with the reason on the card log. Nothing is
  fast-forwarded or pushed. There is no skip branch. A failed test queues a
  fix turn first ("The red result requeues" below).
- **Produced, not promised.** The gate runs at the settle of an `integrated`
  merge report of this project (`ROOT_GATE_PROJECT = "ottr"` in
  `src/rootTestGate.ts`), before the fast-forward and push
  (`serverPush`, `src/turn.ts`). The running board cannot gate its own merge
  with code that is not deployed; the gate activates when the merged main
  deploys (the image update flow), and until then CI's root job and the host
  script remain the only uid-0 runners. A merge of a board that predates this
  code is ungated — named here as the deployment boundary, not hidden.
- **All jobs at the same time.** The card holds the project's only merge place while
  the gate runs, so the gate sends one job for the first file list, one for each heavy
  file and one for each filter together. The runner's pool (`OTTR_VM_MAX`) decides how
  many run; a job that gets the busy answer keeps its pack and asks again. The result
  names the failures of every job. A gate fault beside a red test parks the card.
- **Sealed pack.** `git archive` runs through `openGitStub`'s stub gitdir
  (no repo config, no info/attributes), like the sync gate's snapshot, so a
  planted filter driver in the worker-writable `.git/config` cannot execute
  at pack time. The node_modules append reads the same worktree the HEAD
  archive came from, so the dependencies match the archived code — there is
  no other pack candidate to fall back to, and a merge agent that removed the
  worktree fails the gate closed instead of testing a wrong tree.
- **Guest-root containment.** The root job keeps uid 0 (its fixtures chown
  and spawn second uids) but its view of its own cgroup is mounted read-only
  (`unshare -m` + ro bind inside the wrapper), so it cannot raise `pids.max`
  or leave the process cap; the agent kills the whole cgroup after the job
  exits and before it composes the result, so no setsid'd writer can race the
  result drive; and a new self-check proves both, through the same as-root
  wrapper the job runs under. The result drive is only as trustworthy as that
  boundary — the gate consumes the agent-recorded exit code and output tails,
  which are written after the cgroup kill.
- **Scope.** Only this project's merges dispatch the gate: the file list and
  the guest bake belong to this repo. Another project's merge never runs it.
- **Coverage.** The gate's jobs cover the root-gated files: the
  uid-fixture files, the heavier fully-gated files, and a name-filtered job
  for each single root fixture in a large file (`-t "under a root runner"`). The
  drift check (`scripts/check-root-test-list.ts`, in `bun run check`) walks
  `src/` and `scripts/` recursively and the repository root, and fails when a
  file carrying a root-gated test (the `[requires uid 0]` marker, an
  `isRoot`/uid-ternary/skipIf-on-uid gate) is neither gated, filtered, nor
  excluded with a recorded reason.
- **No retained archives.** The gate's dispatches remove their staged run
  dirs (target tar and node_modules copy) once the runner answers, so merge
  traffic does not grow /data without a bound.

The CI `Root suite (uid 0)` job stays as the post-push backstop;
`scripts/root-gate-acceptance.ts` stays for the operator, and its plant proof
now requires the planted test's own name in the red run's output — a red exit
alone cannot tell a planted failure from a broken one. The plant proof asserts
deltas against the recorded baseline run: a red baseline is recorded, not
fatal — the suite's known root-only failures are expected-failures pending the
second-uid decision (OTTR-1107, OTTR-1461) — but it must be machine-readable,
and the run after the plant's removal must add no failure neither adjacent run
had: the known root-only group varies run to run on the host, so the allowance
is the union of the baseline run's failures and the planted run's failures
without the plant itself. Without `--plant`, the script still requires a green
uid-0 suite run.

## The red result requeues, a fault parks (OTTR-1574)

A job with a failed test (a `(fail)` line) runs once more in a fresh VM, because a test
with a clock falls over on a busy host now and then. When it is green then, the gate
passes, and the card log names the tests that were red once. A gate fault never runs
again.

A gate failure whose failing jobs all name a failed test
carries the structured `testsRed` fact, and `recoverMergePush` queues the
merge turn again through `queueRebaseTurn` on the `MERGE_PUSH_RETRIES` budget;
the prompt holds the output of every red job as untrusted data, without the lines
of passed tests and at most the last 8,000 characters. Every other failure (no
runner, a runner fault, a failed pack, a timeout, a missing control, an exit
without a failed test, the third red result) parks the card as before, and the
reason names every fault. The gate packs
through the worktree's derived Git anchor and closes its sealed stub on
every path, so a planted `.git` pointer refuses the pack and no board
descriptor leaks (OTTR-1574 findings 35 and 36).

## Boundaries and error cases

- The gate child runs repository code as guest uid 0 inside Firecracker: no
  server credential, task store, agent-layer path, or host filesystem is
  reachable from the guest. The server process never executes worktree code.
- The gate needs the card worktree: its committed HEAD is the tested tree, and
  its node_modules are the only dependencies that provably match it. A merge
  agent that removed the worktree parks the card with the reason; the push
  path's own worktree-optional contract is unchanged.
- A runner or guest older than the server answers without the root marker,
  and the gate fails closed on it. The stack deploys the server and the
  runner from one image, so the window exists only for a partial manual
  restart.
- The bound test of OTTR-1379 keeps the board's 2 s (10 s under Stryker). Its
  root-run contention is a real perf debt: card OTTR-1442 owns the fix.

## Acceptance checks

- A job that is red once and then green passes, with its tests named in the card log; a
  job that is red twice fails; a fault never repeats.
- Sequence tests (`src/turn.test.ts`): two red gates queue the merge turn, the
  third parks the card, and none calls a push; a gate fault parks the card,
  logging its output; a passing gate logs the produced-run line
  and the push goes out; a no-runner gate parks (fail closed); the gate
  carries the card worktree and runs only for this project — another
  project's merge with the gate wired never dispatches it.
- Dispatch tests (`src/rootTestGate.test.ts`): the sealed archive reaches the
  git spawn with the stub's pins; a gone worktree fails closed with no runner
  call; the no-runner configuration fails closed; a guest without the root
  marker fails closed; a timeout fails; every list and filter gets its job,
  and the jobs run at the same time; a busy runner makes a job wait; the staged archives
  are removed after the answers.
- Guest tests (`src/vmValidate.test.ts`): the root-job wrapper spawns
  `unshare -m` with the read-only cgroup mount; the self-check suite gains
  the root-job cgroup guard, proven through the same as-root wrapper; the
  cgroup kill runs after every job exit.
- Drift test (`scripts/check-root-test-list.test.ts`): nested and root-level
  root-gated files are flagged; covered files pass.
- The full suite stays green as a turn uid, and the first merge after this
  card deploys produces the branch's uid-0 run through the gate itself (a red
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
- The third revision's fail-open edges (no-runner skip, worktree fallback to
  the destination branch, global scope): rejected by the third check; this
  revision closes each one.
- Worker-daemon root-run endpoint: rejected. A worker container mounts the
  shared agent-layer home and the shared oauth and agent.db mounts; root
  worktree code there reads provider tokens and writes the layer other
  projects' turns load.
- Push a branch and wait for CI before pushing main: rejected as the primary
  gate. It adds a CI round trip, a status-poll dependency, and branch cleanup
  to every merge; the VM gate produces the same red-before-push without
  leaving the host. Revisit if a deployment runs neither the runner nor CI.

## Risks

- The gate adds its validation jobs (the runner boots a VM per job) to
  every merge of this project — minutes of wall time, bounded by the
  runner's caps and its pool.
- The gate's file list is a curated subset: the guest's 600 s job cap cannot
  hold the whole suite. The drift check keeps every root-gated file in the
  subset or on the recorded exclusion list; the excluded root-sensitive file
  (app.test.ts, the OTTR-1379 bound) is owned by card OTTR-1442.
- Deployments without the runner park their ottr merges (fail closed) until
  the runner comes up; other projects are unaffected by the scope.
- The `asRoot` flag widens what a board-composed job can do inside the guest.
  The route bodies cannot set it, the guest mounts nothing of the host, the
  job's cgroup view is read-only, the cgroup kill precedes the result write,
  and the result integrity rests on that boundary.

## Non-goals

- No change to the turn uid model.
- No new npm dependency.
- No new wording in `src/prompts.ts`.
- No board-side execution of worktree code outside the VM.
- No store schema change.
- No agent-facing sandbox surface change: route bodies carry no `asRoot`.

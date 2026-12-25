# Post-roll canary turn for each project uid

Status: draft (OTTR-1361; OTTR-1411 keeps the previous image until the canary
ends, fixes the canary's own setup faults, and keeps the last report over a
server restart). This spec adds a canary turn to
`scripts/update-image.ts`, a canary mode to the worker `/run` route, and a
board action that runs the same canary.

## Problem

On 2026-11-21 the per-project turn uid (OTTR-994) went live, and every work
turn failed at start with `agent.db: unable to open database file`. The same
fault class came back on 11-25, 11-26 and 11-27 (store modes), then as EACCES
on the omp run and daemon dirs (OTTR-1339), sessions, blobs, the cache, the git
config dir, and as a 256-process cap (OTTR-1225). About 10 fix cards followed.
All gates were green each time, because the test suite runs with one uid.

`scripts/update-image.ts` deploys main each hour. No step of it starts a turn,
so a new image that stops every turn goes live without a check.

## Goal

After each image roll, the update script proves that a real turn can start and
finish under each project uid on each rolled worker, before those workers take
new work. A failed proof keeps the workers on the previous image and shows a
board notice that names the project, the worker, the step and the error.

## Definitions

- **Canary turn**: one dispatch through the normal classic worker path
  (`startRun` in `src/runner.ts` with a worker target, then the worker's
  `POST /run`), with `canary: true` on the request. The worker runs every
  per-turn preparation step that a real turn runs (turn home, layer copy, store
  access, project identity, git env, workspace chown, cache env, scratch dir,
  uid drop). Then it spawns the fixed script `src/canaryTurn.ts` with
  `process.execPath` (bun) in place of `omp`, with the same argv, cwd, env, uid
  and gid. The script calls no model.
- **Project with a turn uid**: every registered project with a git checkout (a
  project without git runs no turns). The worker derives the uid from the
  project name (`projectTurnUid`). A worker that runs without root keeps the
  legacy identity, and the canary then checks that identity.
- **Canary run**: one canary turn for each pair of a project and a target
  worker. The target workers are the rolled workers (script) or every worker of
  the pool (board action). At most four canary turns run at the same time. A
  canary turn that runs longer than 5 min is stopped and fails with the step
  `timeout`.

## The canary script (`src/canaryTurn.ts`)

The script uses only `node:` modules and `bun:sqlite`, so it reads no repo
`node_modules` as the turn uid. The `commit` step also loads the commit helper
of the installed omp package, which the turn uid already reads to run omp. The
script runs these steps in this order and stops at the first failure:

| Step | What it does |
|---|---|
| `store` | Opens `$PI_CODING_AGENT_DIR/agent.db` (else `$HOME/.omp/agent/agent.db`) read-write with `bun:sqlite`, sets `PRAGMA busy_timeout` to 5000 ms, reads `PRAGMA user_version`, and writes the same value back. That write is a real write transaction that changes no data. A real turn can hold the store's write lock when the canary starts (the 2026-12-03 roll failed asset-forge with `SQLITE_BUSY`); the timeout waits for the lock like sqlite's busy handler instead of failing the step at once. |
| `run` | Creates, writes and removes one probe file in `$HOME/.omp/run` and `$HOME/.omp/run/daemons`. |
| `sessions` | The same probe in `$HOME/.omp/sessions`, `<agent dir>/sessions`, and the `--session-dir` value of its argv. The agent dir is `$PI_CODING_AGENT_DIR`, else `$HOME/.omp/agent`, as in `store`. |
| `blobs` | The same probe in `<agent dir>/blobs` and `<agent dir>/hindsight-outbox`. |
| `cache` | The same probe in `$HOME/.omp/cache` (the native diff cache of `commit.draft`) and `<agent dir>/cache`. |
| `commit` | Writes one file in the cwd (the scratch worktree), then commits it through omp's own commit helper path: `createDraft` and `commitSelection` from `<omp package>/src/commit/selective/` (the code behind the eval `commit.draft()` and `draft.commit()`). The package is the one that `omp` (or `OMP_BIN`) resolves to. The helper runs with the turn env (`GIT_CONFIG_GLOBAL`, the commit identity, the hooks of the repo) and builds its native diff cache. No model takes part. Before the helper runs, the step pins the built-in identity (`Ottr <ottr@localhost>`, `DEFAULT_COMMIT_NAME`/`DEFAULT_COMMIT_EMAIL` in src/gitIdentity.ts) for each ident field the turn's git leaves empty: an ident env var the run env already carries wins, then the git config (`git config user.name` / `user.email` in the turn env), and only a field with neither gets `GIT_AUTHOR_*` and `GIT_COMMITTER_*` env vars. Bun copies no `process.env` write into the C environ that the commit helper's native git spawn reads, so the pin runs at script start: when it fills any field, the script re-executes itself once with the pin in the child env, and the child's git inherits it from process start. The env beats every config scope, so a configured identity keeps winning. Without this, a project whose identity resolves only in the board's git scope (the worker mounts no board gitconfig and strips `GIT_CONFIG_GLOBAL`) fails at `git commit` with "committer identity is not configured" — the 2026-12-03 roll failed vm-smoke this way on both workers; a project without an origin (vm-smoke) then commits like every other project, skipped by nobody. |
| `git-status` | Runs `git status --porcelain` with the turn env (the turn `HOME`, so git reads `$HOME/.config/git`). |
| `fork` | Starts 300 `sleep 2` children at the same time and waits for all of them. A spawn error fails the step, and the script stops the children it started. `OTTR_CANARY_FORKS` (a positive integer) overrides the count for test runs under a finite job process cap. A real canary turn leaves it unset. |
| `sync-gate` | Only when `OTTR_PROJECT` is `agent-data` (`SYNC_GATE_PROJECT`): `POST $OTTR_BOARD_URL/api/projects/agent-data/sync-gate` with `x-board-token` and `x-run-token`, like the `sync_gate` tool. The step passes only on HTTP 200 with `{"canary":true}`. |

A probe dir that does not exist is created with `mkdir -p`, as omp does. A
step that passes prints `canary-step <step> ok` on stdout. A step that fails
prints `canary-fail <step>: <error>` on stderr (one line, at most 500
characters) and the script exits 1. The script exits 0 when every step passes.

The helper call needs no model session: a draft without a change journal
takes the probe file with `take()`, and `commitSelection` commits it. When the
turn uid cannot read its git config dir, the helper fails with
`Could not create diff-cache for similarity checks`, which is the
`commit.draft` failure of the 2026-11-28 operator report.

## Worker (`src/workers.ts`)

- `WorkerRequest` gains `canary?: boolean`. The request validation accepts only
  a boolean.
- When `canary` is true, the spawn command is `process.execPath` with the argv
  `[<abs path of src/canaryTurn.ts>, ...body.argv]`. Every other step of the
  run is the same as for an omp run. `ompPath` does not apply.
- The `/run` token wall applies unchanged. A caller that holds the worker token
  can already run omp with any argv, so the canary mode adds no capability.

## Dispatch (`src/runner.ts`, `src/runTokens.ts`)

- `StartOptions` gains `canary?: boolean`. A canary start without a worker
  target throws `a canary turn needs a classic worker`. The worker dispatch
  puts `canary: true` on the request.
- `RunGrant` gains `canary?: boolean`. The sync gate route answers
  `200 {"canary":true}` for a canary grant after its project checks, and runs
  no sync.

## Board (`src/canary.ts`, `src/app.ts`)

- `runCanaries` runs one canary run. For each project it creates a scratch
  worktree with `git worktree add --no-checkout --detach
  <worktreesDir>/canary-<hex> HEAD` (the owner restore is deferred) and
  checks the files out through the sealed stub (`checkoutFresh`), so a filter
  a turn planted in the turn-writable `.git` config or `info/attributes`
  never runs as the board's uid. It then dispatches the canary turn with:
  - `cwd`: the scratch worktree.
  - `sessionDir`: the project store's sessions dir.
  - `board`: the board URL and token, the project, the task id `canary-<hex>`,
    and a run token with `{ project, taskId, canary: true }`.
  - a log file and data root in a fresh temp dir.
  - `worker`: `{ urls: [<target url>], token }`, so the board's runner holds do
    not stop the canary.
  After the turn, the board removes the scratch worktree
  (`git worktree remove --force`) and the temp dir.
- A result for each pair: `{ project, worker, ok, step, error, ms }`. The step
  comes from the last `canary-fail` line of the stderr tail. A failure before
  the script ran uses the step `prepare` (the scratch worktree) or `dispatch`
  (the worker answered no stream, or the run ended without a `canary-fail`
  line and with a non-zero exit). The error text is redacted with the run
  secrets and cut to 500 characters.
- A run whose worker stream ends without a result (`workerLost`) is not the
  turn's fault, like a real turn's lost worker (runner.ts `workerLostRule`
  requeues it): the canary turn dispatches once more (the same scratch
  worktree, a fresh run token) before it fails. The retry never targets
  another worker: it must test the rolled image. A second lost stream fails
  with the step `dispatch` and the stream-loss reason from the run's stderr
  tail (`worker connection lost: …`, `worker dispatch failed: …`), never the
  bare fixed text, so the next incident names its cause.
- The 2026-12-03 dispatch stream losses (agent-data on worker-b, alate on
  worker-a): what the probes measured, what stays open, and what the next
  incident record carries.
  - Measured bounds (a clean probe run bounds what it ran; it never proves
    absence): the stream code lost no sentinel in 480 real dispatches
    (startRun to serveWorker's `/run` and its reader), 240 of them to freshly
    booted workers in the incident's first-wave shape (OTTR-1411 evidence
    probe, 2026-12-03, 290.8 s). The bound covers these shapes and rates;
    rarer or host-shaped faults stay possible.
  - No shipped layer cuts a silent stream, each pinned: the worker daemon
    serves with Bun's server idle timer off (`idleTimeout: 0` in
    src/workers.ts, since the first public version; an unprotected server
    cuts a silent stream at Bun's 10 s default — probe: the client settles
    `workerLost` after ~12 s with `worker connection lost: ECONNRESET`, and
    the server warns `Bun.serve() timed out a request after 10 seconds`);
    the worker client overrides Bun's client idle timer (`timeout: false`,
    pinned by "a silent turn is not cut by Bun's fetch idle timeout" in
    src/workers.test.ts); the board's stuck-card detector acts at 2 h
    (SILENT_LOG_MS), not seconds.
  - The incident's own reason text was destroyed: the code of that roll
    replaced it with the bare fixed text (the record holds
    "the worker stream ended without a result"), and the run's output tail
    died with the 08:13 server restart. The loss pattern (one pair per
    worker, the same projects passing on the other worker, one image) rules
    out only a fault that is deterministic per image and project; per-worker
    timing, load and state stay possible causes.
  - Residual triggers, and the evidence only the operator host holds: this
    stack runs behind a corporate proxy that has already cut compose calls
    twice (86c4e04d, 483f2866). no-proxy.sh keeps worker-a, worker-b and the
    OTTR_WORKER_URLS hosts off it, so a pool expanded without
    OTTR_WORKER_URLS rides the proxy, whose idle timeout cuts slow streams.
    Docker network churn at a recreate is the second candidate. Naming the
    trigger needs host facts this container cannot reach: the containers'
    logs of the window (the rollback recreate destroyed them), the host's
    proxy env at the time, and its connection-tracking state.
  - What the next incident carries: every dispatch failure names its
    transport reason (`worker connection lost: …`,
    `worker dispatch failed: …`), the retry targets the same rolled worker,
    and the report binds to the roll's runId, so the record shows which hop
    cut the stream and whether a served report is this roll's.
- `POST /api/canary` with the body `{ workers?: string[], source?: "manual" | "roll" }`:
  - `workers` names runner ids as `GET /api/drain` lists them. An unknown id or
    `local` answers 400. Without `workers`, the targets are all pool workers.
  - No classic worker pool answers 400 `the canary needs a classic worker pool`.
  - A canary run that already runs answers 409. Two overlapping calls start
    exactly one run.
  - Else the route answers `202 { "started": true, "runId": <hex> }` and the
    run continues in the background. `runId` names the run it started (8
    random bytes hex), so the caller can bind the finished report to its call.
  - The route has the same auth as `POST /api/drain` (the session, or the
    loopback call with the board origin).
- `GET /api/canary` answers the `CanaryView`: `{ running, last }`, where `last`
  is the newest `CanaryReport`
  (`{ runId, source, startedAt, finishedAt, ok, results }`) or null. The state
  frame carries the same view as `canary`.
- Each report carries the `runId` of the run that made it, so the update
  script can bind the report to its roll. A server restart during an active
  run serves the previous report from the `canary-last` record with
  `running: false` (the record bullet below). The update script uses the
  `runId`s to reject that stale pass: a finished report whose `runId` differs
  from the `runId` of the started run fails the gate like any other canary
  failure, so a restart can never approve an untested image on a stale pass.
  Old boards answer 202 without a `runId` and keep in-memory reports only, so
  the binding falls back to today's pass-on-`ok` behavior there.
- The last report survives a server restart. Each finished run writes the full
  report to the record `canary-last` beside the board home, and the controller
  loads it at construction, so `GET /api/state` and `GET /api/canary` show the
  last report after a restart (the 2026-12-03 restart lost the report and only
  the failure records kept it). A record that fails to sanitize (shape, field
  lengths, control characters, more than 200 results, more than 100 kB) shows
  no `last`. The record never holds secrets: result errors are already
  redacted.
- The notice: a failed run writes `canary-failed` next to the board home
  (`dirname(boardOmpHome())`, the dir of `seed-failed`) as JSON
  `{ since, source, failures: [{ project, worker, step, error }] }`, with at
  most 20 failures. A passing run removes the file. The state frame adds one
  warning for each failure (at most five):
  `Canary turn failed for <project> on <worker> at step <step>: <error>`.
- The rollback notice: the update script owns the record `canary-rollback`
  beside `canary-failed`, as JSON `{ since, state, why, text }`. `why` names the
  reason for the rollback, and `text` names a failed rollback step. The board
  never writes or removes it, so a canary result of the board cannot hide a
  rollback that the update ran for another reason. The state frame adds one
  warning:
  - `running`: `The update rolls the workers back to the previous image now: <why>`
  - `done`: `The update rolled the workers back to the previous image: <why>`
  - `failed`: `The update could not roll the workers back to the previous image: <text> (rollback reason: <why>)`
- The view sanitizes both records like `seedFailedView` (no control
  characters, capped lengths). A record that fails to sanitize shows no notice.

## Board action

Settings, section Runners: a block "Canary turn" with a "Run canary" button.
The button posts `{}` to `/api/canary`. The block shows the state of
`state.canary`: the run that runs now, or the last report with one line for
each failure (project, worker, step, error) or the pass count.

## Update script (`scripts/update-image.ts`)

1. Before a worker recreates, the script reads the image id that the worker's
   container runs (`docker compose ps -q <svc>`, then
   `docker inspect -f {{.Image}} <container>`). A read failure stops the roll
   of that worker with an error, because a roll without a rollback target is
   not safe. The script then tags that id with the local tag
   `ottr-previous:<service>` before the recreate, and a failed tag stops the
   roll the same way. The tag keeps the previous image non-dangling for the
   whole canary window: the build moves the compose image name to the new
   image, so the previous image is otherwise dangling and unused, and the
   2026-12-03 rollback died with `No such image` because something had removed
   it. The end-of-run `docker image prune` (dangling images with the
   `ottr.image=worker` label only) can never remove a tagged image. After the
   canary ends — pass, skip, or a completed rollback — the script removes the
   tag again (`docker image rmi -f ottr-previous:<service>`); a failed removal
   only logs, and a failed rollback keeps the tag (its image may be needed
   again). The next roll retags, so a host keeps at most one extra previous
   image per service.
2. Each rolled worker stays held from its recreate until the canary ends. In
   the hold phase the script keeps the hold that it already posted. In the
   idle-first phase it posts the hold just before the recreate. A hold lapses
   30 min after its last POST, and a later worker can keep the roll waiting
   for up to 1 h. So after each poll pause of the run (a later worker's turn
   wait and connect probe, the canary poll, the rollback), the script renews
   the hold of every worker that rolled before. When the board refuses a
   renewal, that worker may have taken turns on the untested image: the script
   treats the canary as failed and rolls back.
3. After the worker loop and before the server step, when at least one worker
   rolled, the script posts `{ workers: [<rolled ids>], source: "roll" }` to
   `/api/canary` inside the server container, then polls `GET /api/canary`
   every 5 s until `running` is false, for at most 20 min.
4. Pass: the script removes `canary-rollback` (an earlier rollback notice), ends
   the hold of each rolled worker, and goes to the server step.
5. Fail: the script rolls back every rolled worker. It treats these cases as a
   failure, each with its own `why`:
   - a failed report (`the canary failed`),
   - a start answer other than 202 or 404,
   - a state that it cannot read,
   - a poll past 20 min,
   - a refused hold renewal with a passed canary.

   The script first writes `canary-rollback` with `state: "running"`. Then, for
   each rolled worker, it tags the saved image id with the compose image name
   (`docker image tag <id> <name>`), recreates the worker
   (`docker compose up -d --no-deps --wait <svc>`), and waits for its healthz.
   After the last rollback it writes `state: "done"`, ends the holds, and stops
   with exit 1. The server does not roll.
6. A roll that stops in the worker loop (a later worker's failed recreate, a
   failed connect probe, a failed image id read, a refused hold) never ends a
   hold on an untested image. The workers that rolled before the stop get no
   canary, so the script rolls them back as in step 5, with the `why`
   `the roll stopped before the canary: <stop line>`. A worker that stopped at
   its recreate or its connect probe can already run the new image, so it rolls
   back too. Then the run stops with the stop's exit code.
7. An old server without the route answers 404. The script logs
   `the board has no canary route: the canary is skipped`, ends the holds, and
   goes on. The first roll of this feature takes this path, because the server
   rolls last.
8. The whole-board path for old boards and the start of a stopped stack run no
   canary: no board runs, or the board has no runner API.

The next hourly run builds main again. When main still breaks the canary, the
workers roll, fail and roll back again, and the notice stays. A fix on main
clears it on the next run.

## Boundaries and error cases

- A rollback step that fails writes `canary-rollback` with `state: "failed"`
  and the stop line, then stops the run with exit 1 and the docker output. The
  holds then lapse 30 min after the last renewal.
- A canary run on the board action never rolls anything back. It only reports.
- The canary does not run on microVM targets. They have no project uid. The
  update script leaves the `vm-runner` service out of the canary list, and the
  board route takes only classic pool workers.

## Acceptance checks

- `src/canaryTurn.test.ts` plants each historic fault and shows the step name.
  Without root, a mode that denies the test uid stands for the mode of another
  owner:
  - the store file with mode 000 fails `store`,
  - the omp run dir with mode 000 fails `run`,
  - the git config dir with mode 000 fails `commit`: omp's commit helper
    cannot create its diff cache, the `commit.draft` failure of the operator
    report,
  - a process cap below the fork count (`ulimit -u`) fails `fork`,
  - under the same cap, `OTTR_CANARY_FORKS=32` lets `fork` pass.
  The other tests that run every step set `OTTR_CANARY_FORKS=32`, so they fit
  the 256-task job cap of the root test gate.
  The store, run and config faults go through the real dispatch path
  (`startRun` to `serveWorker`). Every test that reaches the `commit` step
  needs the installed omp and skips without it, like
  `scripts/eval-bridge-contract.ts`. The worker image and the dev host have
  omp.
- The root-only test runs the canary through the real dispatch path under a
  real second uid (the worker's `turnUid` option). The worker now repairs the
  original faults before each turn: a root-owned `agent.db` with mode 600 and a
  root-owned shared `.omp/run` with mode 700 pass (OTTR-1291, OTTR-1339). The
  test then plants the faults that the worker does not repair: a root-owned
  shared `.omp` with mode 700 fails `store`, and a root-owned shared `.config`
  with mode 700 fails `commit`.
- `scripts/update-image.test.ts`: a sequence test where a failing canary leaves
  the previous image in place (the tag and recreate calls), writes no server
  roll, records `canary-rollback` (`running`, then `done`), and ends with exit
  1. Each failure path records its own `why`. A sequence test where a passing
  canary removes the rollback record, ends the holds and rolls the server. A
  sequence test where a later worker keeps the roll waiting past 30 min, and
  the hold of the earlier rolled worker is renewed after each poll until the
  canary ends. A sequence test where the board refuses a renewal, and the
  passed canary rolls back. Sequence tests where a later worker's recreate,
  connect probe or image id read stops the roll, and the earlier rolled
  workers (and the half-rolled one) run their previous image again before
  their holds end.
- A rollback test with a pruned image fails before the fix: while the canary
  polls, the previous image has already been removed (the fake docker models
  the image id as gone at the rollback's tag call), and the run must still
  restore both workers because the pre-recreate `ottr-previous:<service>` tag
  shielded the image. It asserts the tag call before each recreate and the
  `rmi` release after the canary ends.
- `src/canaryTurn.test.ts`: a store locked by another connection fails before
  the fix and passes once the lock clears inside the busy timeout. A turn home
  with no git identity anywhere (no home gitconfig, no repo config, system
  config pointed at an empty file, no ident env vars) fails the commit step
  before the fix and commits with the built-in identity after it; a home
  gitconfig and dispatched ident env vars still win over the default.
- `src/canary.test.ts`: a lost worker stream dispatches once more and passes;
  two lost streams fail at `dispatch` with the stream-loss reason in the error;
  a retry whose connect fails names the `worker dispatch failed` line and not
  the bare fixed text (red against the pre-OTTR-1411 reason extraction); the
  timeout path does not retry. A finished run writes `canary-last`, a new
  controller over the same record dir (a restart) serves it as `last` through
  the view and the state frame, a passing run replaces it, and a record that
  fails to sanitize shows no `last`.
- `src/canary.test.ts`: the report binds to its run. The restart sequence over
  one record dir: a finished passing run leaves its report (with its `runId`)
  in `canary-last`, a next run in flight, and a fresh controller over the same
  dir (the restart) serves that stale passing report with `running: false`.
  `start()` answers its own `runId`, and the finished report carries it. A
  `canary-last` record without `runId` stays valid (an old record), and a
  record with a control character in `runId` shows no `last`.
- `src/canary.test.ts`: the lost-stream retry over the real transport (real
  `startRun` to `serveWorker`'s `/run` to `consumeRun`, gated on the installed
  omp): a real worker that stops mid-turn (a store lock holds the turn while
  the server stops) fails at `dispatch`; a real stream loss on a fixed port
  dispatches once more to a fresh worker on the same port and passes.
- `scripts/update-image.test.ts`: a report from another run cannot pass the
  canary. The POST answer names run-1, the finished report (a pass) names
  run-0, and the run treats the mismatch as a failure: exit 1, the full
  rollback of worker-a and worker-b, and a log line that names the board
  restart during the canary.
- `src/canary.test.ts`: the rollback notice shows each state with its reason
  without a canary record, a board canary result never removes the rollback
  record, two overlapping `POST /api/canary` calls start exactly one run, and a
  failed run writes the notice record that a passing run removes.

## Interim operator state

The operator holds this interim state (2026-11-29):

- `/root/.omp/run`, `/root/.omp/run/daemons`, `/root/.omp/cache`,
  `/root/.omp/sessions`, `/root/.omp/agent/blobs`,
  `/root/.omp/agent/hindsight-outbox` with mode `1777`, and `a+rX` on
  `/root/.omp/puppeteer` (docs/WORKERS.md, "Operator report and
  post-deployment checks").
- A host watcher that restores the modes every 60 s.

`/root/.omp/agent` mode `1777`, `agent.db` mode `666` and `/root` mode `711`
are not interim: `bootTurnIsolation` in `src/turnUid.ts` sets them at each
worker boot (OTTR-1291). This card does not change them.

When a canary run passes on a build with the interim state removed, the
interim state can go. Remove it with these commands on each worker host:

1. Disable the host watcher that restores the modes every 60 s.
2. In each worker container (`docker compose exec -T <worker> sh -c '...'`):

       chown 0:0 /root/.omp/run /root/.omp/run/daemons /root/.omp/cache /root/.omp/sessions /root/.omp/agent/blobs /root/.omp/agent/hindsight-outbox /root/.omp/puppeteer
       chmod 0700 /root/.omp/run /root/.omp/run/daemons
       chmod 0755 /root/.omp/cache /root/.omp/sessions /root/.omp/agent/blobs /root/.omp/agent/hindsight-outbox /root/.omp/puppeteer
       stat -c '%u:%g %a %n' /root/.omp/{run,run/daemons,cache,sessions,agent/blobs,agent/hindsight-outbox,puppeteer}

3. Run the canary from Settings, Runners, "Run canary". It must pass for every
   project on every worker.

Record: no canary run has passed on a build without the interim state yet.
Replace this line with the date, the commit and the result when it does.

## Non-goals

- No change to the isolation design itself.
- No canary for the server's own local turns (merge, retro, board check).
- No rollback of the server image.

## Alternatives considered

- A canary inside the image build (a test stage): it runs without the real
  volumes, the real modes and the real pid cap, which caused every fault above.
- A real model turn: it costs tokens, needs a provider, and its failure modes
  are not about the uid.
- A canary on one project only: each project has its own uid, home and layer
  copy, and OTTR-1339 broke some homes and not others.

## Risks

- 300 forks per canary turn and four turns at a time start up to 1200 short
  `sleep` processes. They end after 2 s.
- The canary writes `user_version` into the shared store. The value does not
  change.
- A canary commit lands only on a detached HEAD in a scratch worktree, and git
  removes it at its next gc.
- The `ottr-previous:<service>` tag protects the previous image only against
  the script's own prune (dangling images, `ottr.image=worker` label). An
  external `docker image prune -a` or `docker system prune` on the host
  removes unused images regardless of tags and can still take the rollback
  target mid-window; the operator's cleanup jobs must keep that window (at
  most about 25 min: the worker loop tail, a 20 min canary limit, the
  rollback) free of `-a` prunes, or exclude the `ottr-previous/*` tags.

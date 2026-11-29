# Post-roll canary turn for each project uid

Status: draft (OTTR-1361). This spec adds a canary turn to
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
| `store` | Opens `$PI_CODING_AGENT_DIR/agent.db` (else `$HOME/.omp/agent/agent.db`) read-write with `bun:sqlite`, reads `PRAGMA user_version`, and writes the same value back. That write is a real write transaction that changes no data. |
| `run` | Creates, writes and removes one probe file in `$HOME/.omp/run` and `$HOME/.omp/run/daemons`. |
| `sessions` | The same probe in `$HOME/.omp/sessions`, `<agent dir>/sessions`, and the `--session-dir` value of its argv. The agent dir is `$PI_CODING_AGENT_DIR`, else `$HOME/.omp/agent`, as in `store`. |
| `blobs` | The same probe in `<agent dir>/blobs` and `<agent dir>/hindsight-outbox`. |
| `cache` | The same probe in `$HOME/.omp/cache` (the native diff cache of `commit.draft`) and `<agent dir>/cache`. |
| `commit` | Writes one file in the cwd (the scratch worktree), then commits it through omp's own commit helper path: `createDraft` and `commitSelection` from `<omp package>/src/commit/selective/` (the code behind the eval `commit.draft()` and `draft.commit()`). The package is the one that `omp` (or `OMP_BIN`) resolves to. The helper runs with the turn env (`GIT_CONFIG_GLOBAL`, the commit identity, the hooks of the repo) and builds its native diff cache. No model takes part. |
| `git-status` | Runs `git status --porcelain` with the turn env (the turn `HOME`, so git reads `$HOME/.config/git`). |
| `fork` | Starts 300 `sleep 2` children at the same time and waits for all of them. A spawn error fails the step, and the script stops the children it started. |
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
  worktree with `git worktree add --detach <worktreesDir>/canary-<hex> HEAD`,
  dispatches the canary turn with:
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
- `POST /api/canary` with the body `{ workers?: string[], source?: "manual" | "roll" }`:
  - `workers` names runner ids as `GET /api/drain` lists them. An unknown id or
    `local` answers 400. Without `workers`, the targets are all pool workers.
  - No classic worker pool answers 400 `the canary needs a classic worker pool`.
  - A canary run that already runs answers 409. Two overlapping calls start
    exactly one run.
  - Else the route answers 202 `{ "started": true }` and the run continues in
    the background.
  - The route has the same auth as `POST /api/drain` (the session, or the
    loopback call with the board origin).
- `GET /api/canary` answers the `CanaryView`: `{ running, last }`, where `last`
  is the newest `CanaryReport` (`{ source, startedAt, finishedAt, ok, results }`)
  or null. The state frame carries the same view as `canary`.
- The notice: a failed run writes `canary-failed` next to the board home
  (`dirname(boardOmpHome())`, the dir of `seed-failed`) as JSON
  `{ since, source, failures: [{ project, worker, step, error }] }`, with at
  most 20 failures. A passing run removes the file. Each canary result also
  removes `canary-rollback` (below). The state frame adds one warning for each
  failure (at most five):
  `Canary turn failed for <project> on <worker> at step <step>: <error>`.
- A `roll` record adds one rollback warning. The board writes the canary
  record before the rollback starts, so the line states only what the update
  script's record `canary-rollback` (`{ ok, text }`, beside `canary-failed`)
  proves:
  - no record, or an unreadable one:
    `The update rolls the workers back to the previous image now. Its result is not known yet.`
  - `ok: true`: `The update rolled the workers back to the previous image.`
  - `ok: false`: `The rollback of the workers to the previous image failed: <text>`
- The view sanitizes both records like `seedFailedView` (no control
  characters, capped lengths). A canary record that fails to sanitize shows no
  notice.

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
   not safe.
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
4. Pass: the script ends the hold of each rolled worker and goes to the server
   step.
5. Fail (a failed report, a poll past 20 min, or an error answer other than
   404): for each rolled worker the script tags its saved image id with the
   compose image name (`docker image tag <id> <name>`), recreates the worker
   (`docker compose up -d --no-deps --wait <svc>`), and waits for its healthz.
   After the last rollback the script writes `canary-rollback` with
   `{"ok":true}`, then it ends the holds and stops with exit 1. The server does
   not roll. The board notice comes from the route (step 3).
6. An old server without the route answers 404. The script logs
   `the board has no canary route: the canary is skipped`, ends the holds, and
   goes on. The first roll of this feature takes this path, because the server
   rolls last.
7. The whole-board path for old boards and the start of a stopped stack run no
   canary: no board runs, or the board has no runner API.

The next hourly run builds main again. When main still breaks the canary, the
workers roll, fail and roll back again, and the notice stays. A fix on main
clears it on the next run.

## Boundaries and error cases

- A rollback step that fails writes `canary-rollback` with `{"ok":false}` and
  the stop line, then stops the run with exit 1 and the docker output. The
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
  - a process cap below the fork count (`ulimit -u`) fails `fork`.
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
  roll, records `canary-rollback`, and ends with exit 1. A sequence test where
  a passing canary ends the holds and rolls the server. A sequence test where a
  later worker keeps the roll waiting past 30 min, and the hold of the earlier
  rolled worker is renewed after each poll until the canary ends. A sequence
  test where the board refuses a renewal, and the passed canary rolls back.
- `src/canary.test.ts`: the rollback line names only what `canary-rollback`
  proves (running, done, failed), and a new canary result removes an earlier
  rollback record.
- `src/canary.test.ts`: two overlapping `POST /api/canary` calls start exactly
  one run, a failed run writes the notice record and the warning, and a passing
  run removes it.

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

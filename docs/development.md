# Development

The commands are the same in bash and PowerShell:

```sh
bun run check          # tsc, biome, boot smoke, license allowlist, scratch-image guard, agent-data sync guard, UI-screenshot reminder
bun test --timeout=20000  # 20 s per-test ceiling (Bun honors no bunfig key for it)
bun run test:mutation  # StrykerJS, fourteen configs with break thresholds
bun run audit:quality  # duplicate and dead code
bun run dev            # UI-only demo board on port 5747
```

A mutation run stays inside the host CPU and the worker's free memory. Each config takes the concurrency from the CPU: half of `os.availableParallelism()`, at least 1, capped at the config's measured maximum. At run start the sizing also reads the cgroup v2 limit (`/sys/fs/cgroup/memory.max` and `memory.current`) and lowers the value to what the free memory allows: 400 MiB per slot with a 1 GiB reserve, never below 1 slot, so a run cannot push a shared worker into an OOM kill. With no cgroup limit (Windows, `memory.max` = `max`) the CPU rule decides alone, and `STRYKER_CONCURRENCY` overrides every rule when set. Each run logs one line with the chosen slot count, the free memory and the rule that decided. A worker runs one mutation run at a time: each run holds a host-global lock file (`join(process.env.OTTR_TMP_ROOT ?? tmpdir(), "ott-stryker.lock")`). A second run waits and logs that it waits. A run removes a lock whose holder died. Each checkout gets its own Stryker sandbox parent (`tmpdir()/ott-stryker-<hash of its root>`) and wipes it at run start, so a killed run's leftover sandbox can never reach another run. At a normal run end the run also sweeps the process table: `scripts/stryker-load.mjs` `sweepSandboxProcesses` kills every process whose command line names the run's sandbox parent (a killed or timed-out mutant run can orphan the `bun -e` children a test spawned, and they spin at full CPU), and the run prints one line with the killed and failed counts — zero leftovers is the normal case (OTTR-1244). Each config keeps its own incremental cache (`reports/stryker-incremental-<config>.json`, one copy per card worktree; git does not track them): a rerun re-tests only the mutants whose code or covering tests changed. The board saves each project's caches in its server-only data dir and seeds them into review worktrees, so a review reuses the last review's verdicts (docs/specs/mutation-cache.md). The release delta gate passes `--force`, so a release always measures fresh (ARCH-REVIEWS.md "Delta gate").

Both mutation package scripts first run `bun scripts/mutation-preflight.ts`.
The preflight requires 2 GiB free on the TMPDIR filesystem and 4 GiB of Linux `MemAvailable`.
It prints the measured bytes, the minimum bytes, and the lock state.
A live lock blocks the preflight.
Only an `ESRCH` PID probe permits stale-lock removal.
Other probe errors and invalid locks fail without removal.

`MUTATION_MIN_TMP_FREE_BYTES` and `MUTATION_MIN_MEM_AVAILABLE_BYTES` can raise these minimums, but cannot lower them.
If another run takes the lock after the preflight, Stryker still waits through its existing lock.
The preflight never starts Stryker or stops a process.
See the [preflight contract](specs/mutation-preflight.md) for failure cases and tests.

A running card shows a live **Mutation testing** meter when the card's progress line matches the card format `<tool> <pct>% · <tested>/<total>[ · <stats tail>]`. The tail splits on ` · `, and a part like `38 survived (0.9%)`, `2 timed out`, `~2h 59m elapsed` or `~1h 23m left` becomes a labelled row while any other part shows raw. Ottr builds that line today from two tools only, in `src/stryker.ts`: a Stryker run (Node, read from the run's output through the `stryker-tap.cjs` copy when stdout is a pipe) and a Python `mutate.py` runner. Another tool needs no parser. Let the turn print one event line on the run's stdout stream, `{"type":"ottr_progress","text":"cargo-mutants 42% · 100/240 · 3 survived (1.2%)"}`, and the runner stores the `text` as the card's progress (`PROGRESS_EVENT` in `src/stryker.ts`, read in `src/runner.ts`). The meter's label stays `Mutation testing` whatever tool prints the line.

CI runs check, tests, dependency audit, e2e, gitleaks and zizmor on every push; weekly workflows add Docker build checks, Trivy, a warn-only Opengrep SAST scan over `src/` and an OWASP ZAP baseline scan. Package versions stay 7 days back (`bunfig.toml`), and every action pins a full commit SHA.

### The board-repo guard (OTTR-1162)

`bun test` never writes the enclosing repository (the board's own checkout). Two layers hold that rule. Every git spawn of the suite passes `fixtureGitEnv()` (`src/gitRepoEnv.ts`), which strips `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, `GIT_OBJECT_DIRECTORY`, `GIT_ALTERNATE_OBJECT_DIRECTORIES`, `GIT_NAMESPACE` and `GIT_COMMON_DIR`, so a poisoned session env cannot redirect a fixture call to another repository. A preload (`src/test/boardRepoGuard.ts`, wired in `bunfig.toml`) puts a `git` shim first on `PATH`: a write command whose repository resolves to the enclosing one exits 126 and fails the test. Reads stay allowed, so a concurrent tracker merge of another card never turns the run red. The drill test builds its own shim instance with a fixture repository as the watched repo — it never points `GIT_DIR`, `GIT_WORK_TREE` or a cwd at the enclosing repository, so a shim bug during a drill cannot write the real one. Production `git()` (`src/worktree.ts`), the turn and worker env (`withoutGitAuth` in `src/runner.ts`) and the release command env (`releaseEnv` in `src/release.ts`) strip the same names at their spawn points; `sealedGit` passes them per call and wins.

For UI work use `bun run dev`: it seeds five demo projects in `.dev/` (a fresh root per start), starts no agents, and never touches a real board. A board whose pinned `OTTR_DEV_ROOT` is held by another board seeds its own root `.dev-<PORT>/` and prints a warning, so set a free `PORT` for it. It also backs `bun run readme-screenshot`, the one-command way to refresh the board screenshot under `.github/assets/`.

Coarse-pointer controls keep a 44×44 CSS px minimum, including the meter button, Add draft, Help, and Done tools. Fine-pointer layouts keep their compact sizes. Check these controls at 320px and 375px in both themes. Exercise adjacent actions to check for overlap.

### Screenshot proofs for UI cards

A UI change needs a picture of the new surface. `bun run dev` serves the demo board on port 5747 and touches no real board. Each start seeds its own fresh scratch root under `.dev/` (unless `OTTR_DEV_ROOT` pins it), so two boards in one checkout never share a seeded database.

Workers also provide pinned `agent-browser@0.41.1` for shell proofs when MCP is locked.
Chrome-devtools MCP remains primary.
Read the [worker browser workflow](WORKERS.md#browser-cli-in-workers) before first use.
Its direct screenshot command follows the same PNG signature and proof rules below.

1. Create the shots folder and start the demo board from inside the shot script — never as a named background service held across tool calls (registered boards die between calls and the proof phase burns restart loops). Bind every run to a fresh port number — never port 0: the board prints `http://127.0.0.1:${PORT}` straight from its env value, so with PORT=0 the printed URL and step 2's readiness poll name a port nobody bound — and give the run its own `mktemp -d` state directory and its own puppeteer profile (`--user-data-dir`), so parallel boards never collide. Keep `timeout` on the board command, but never trust it to free the port: `timeout` signals `bun run`, and the server child survives it, so `timeout N bun run dev` can outlive N with the board still holding its port — the standing no-kill rule stays intact:

   ```sh
   mkdir -p shots
   port=$(( 50000 + $$ % 10000 ))   # fresh port per run; keep out of 4700-4899, e2e-steer's range
   state=$(mktemp -d)               # own state directory per run
   PORT=$port OTTR_STATE_DIR="$state" timeout 900 bun run dev &
   ```

A shot harness stops its spawned board on every exit path through try/finally with the `stopChildren` pattern of `scripts/readme-screenshot.ts`; `timeout` alone leaves an orphan that holds the seed lock.

Never wait for a leftover board to expire, and never reuse a port while any board still holds it: with this step's fresh port and state directory a leftover board cannot block the run, so switch to a new port and start the new board at once — let the tracker expire the old one.

2. Wait for readiness by polling the port with a bounded loop, not a fixed sleep, and fail the script when the board never comes up:

   ```sh
   for i in $(seq 1 60); do curl -fsS "http://127.0.0.1:$port/" >/dev/null && break; sleep 0.5; done
   curl -fsS "http://127.0.0.1:$port/" || exit 1
   ```

3. Open the UI in a browser tab and drive it to the state you want to show.
4. Save each shot in one program step with puppeteer `page.screenshot({ path: 'shots/<name>.png' })`. Never move the image bytes through agent text.
5. Verify each file. The first eight bytes must print `89 50 4e 47 0d 0a 1a 0a`:

   ```sh
   for f in shots/*.png; do echo "$f: $(od -An -tx1 -N8 "$f")"; done
   ```

6. Pass the worktree-relative paths in `report_outcome`'s `shots` field, for example `shots/board.png`. The board rejects a path outside the worktree.

A UI work turn also runs the blind visual check on the finished shots before committing: a fresh subagent whose only input is the shots' file paths — never the diff, the code, `DESIGN.md` or the task text — reports what looks broken or off (layout, spacing, contrast, cut-off text, wrong state); fix what it finds or say in the report why the shot is correct as intended.

`/shots/` and `/*.png` sit in `.gitignore`, so the shots stay out of `git status` and never enter a commit.

The README board screenshot has its own one-command path: `bun run readme-screenshot` starts the demo board, opens the Lumen project in headless Chrome (1440x900, dark theme, `en-US` locale), waits out the entrance animations, and writes `.github/assets/screenshot.png`. Run it in the same work as a `src/ui` change that alters what the board shows; behaviour-only or off-screen changes need no new shot. The script finds Chrome in the puppeteer cache (`~/.cache/puppeteer`, then `/root/.cache/puppeteer` for a service `HOME`) or on `PATH` — `OTTR_SCREENSHOT_CHROME` names a binary directly — and adds no dependency: it drives Chrome over CDP with Bun's WebSocket client. Spec: `docs/specs/readme-screenshot.md`.

If the demo board misses the 30 s readiness deadline, the script stops that child and retries once.
The second attempt uses a free port and fresh temporary demo and state directories.
A second timeout exits 1 with the same readiness error.
`bash scripts/readme-screenshot.ts` runs the same capture through Bun.
Demo board environments omit `OTTR_VM_RUNNER_URL`, so host VM runner settings cannot block the capture.
This prevents the missing-token startup error. The retry handles only readiness timeouts.

Card views have a one-command path too: `bun scripts/card-shot.ts --view card --pr 53`. The script plants a parked PR-mode card (`stage` merging, PR #53 open, never "done") and a normal done card into a fresh demo pool. It boots its own board on a free port and writes the requested views to `shots/`. The views are `card` (the PR card's drawer), `done` (the contrast card), and `board` (the Lumen project face); `--view` can repeat. The script writes its fixture rows with direct sqlite before the board boots, so no write touches a live board's database. It bounds every wait with a watchdog, verifies each PNG signature, and stops only the children it started. It calls `process.exit` once the artifacts verify, so it cannot hang after success. Use it instead of a throwaway shot script. Spec: `docs/specs/card-shot.md`.

### Video proof

Record a silent MP4 or WebM with your project's tools. Aim for 5–15 seconds.
Save the clip under `shots/`. The limit is 6 MiB per clip.
Pass up to two entries as `videos: [{path, description}]` in `report_outcome`.
Use a worktree-relative path and describe what changes during playback.
Include required screenshots in `shots` as usual. A video does not replace them.

For the Tannwald example (TANN-53), record a dodge with **Motion blur** on.
Check that the player blurs during the dodge and that a camera turn alone stays sharp.
If the worker cannot record the scene, use a host with the Tannwald renderer.
From an Ottr worktree on the host, run this command with the path to your clip:

```sh
bun scripts/card-shot.ts --view done --pr 53 --video "/path/to/clip.webm"
```

Use any valid `--pr` number with `--view done` and no other view.
The script requires Bun, a local Chrome binary, and a clip that Chrome can decode.
It uses a temporary demo board and a separate Chrome profile. It does not use a live board.
After reload, the script checks video playback and seek.
It also checks that Enter opens the screenshot at full size and Escape closes it.
It writes `shots/video-proof.png` in dark mode and `shots/video-proof-phone.png` in light mode.
The entire video player must fit within the phone viewport.
Use the actual Tannwald recording to check for blur during movement. A fixture checks only Ottr's playback path.

The script stops its board and Chrome children. It prints the two temporary directories for manual cleanup.
After the script exits, remove only those printed directories when you no longer need them.
Keep the original clip and any PNG files that you need for the report. Do not commit the files in `shots/`.

## PostgreSQL test infrastructure

Card C adds PostgreSQL test infrastructure only.
Ottr still uses SQLite for product state.
This service does not add a PostgreSQL product backend or a supported local backend setup.
See the [backend specification](specs/postgres-backend.md) and [ADR 0013](adr/0013-postgresql-backend-and-async-stores.md).
The README remains accurate for SQLite.

The specification selects PostgreSQL 18 as the minimum major and PostgreSQL 19 as the test target major.
Compose and the CI `check` job use this exact image:

```text
docker.io/library/postgres:19.0@sha256:4ea94de574c17f0372722806c949757050fbb1cd7648410fe45d6bba275cc00e
```

The digest comes from the [official Docker Hub tag API for `library/postgres:19.0`](https://hub.docker.com/v2/repositories/library/postgres/tags/19.0).
The tag API records its last push as 2026-11-26.
Card F must reuse this exact digest for its optional production service.
The production service does not exist on card C.

### Isolated service and operator action

The compose service `postgres-test` uses profile `pgtest` and the default compose network.
The server and workers reach it by its service name.
It publishes no host port.
PostgreSQL stores its data under `/var/lib/postgresql` (the 19 image sets `PGDATA=/var/lib/postgresql/19/docker`), which this service mounts as tmpfs.
Data does not survive a service recreation.

Trust authentication without a password is an explicit exception for this isolated, disposable test service.
Any container on the default network can access its test data.
Never put production data or credentials in this service.
Never use this configuration as a production example.
The checked-in test URL contains no password or secret.
Keep `OTTR_DATABASE_URL` out of workers and settings.
The two test variables are separate from production backend selection.

After merge, the operator must add `pgtest` to the existing `COMPOSE_PROFILES` list in the compose environment file.
Keep any profiles that the stack already needs.
Set both test variables in that file:

```dotenv
OTTR_TEST_PG_URL=postgres://postgres@postgres-test:5432/postgres
OTTR_REQUIRE_PG_TESTS=1
```

Recreate the stack so the server and workers receive both variables:

```sh
docker compose up -d --force-recreate
```

Do not use `127.0.0.1` for the test URL inside the compose stack.
Loopback refers to each container itself.
The CI job runs directly on `ubuntu-latest`, so it uses `127.0.0.1` and the ephemeral host port from `job.services.postgres-test.ports[5432]`.
The `bun test` step's environment passes both variables to the test processes and their children.
GitHub does not allow the `job` context in the job-level environment, so the step environment is the only valid place for the URL expression.
CI uses the same trust exception and tmpfs data.

### Per-file database fixture

Import `readPostgresTestConfig` and `createPostgresFixture` from `src/test/postgres.ts`.
Read the configuration once per test file.
Create one fixture in that file's `beforeAll` hook.
Await `fixture.close()` in its `afterAll` hook.
If the configuration is absent, use `test.skip` for that file's PostgreSQL tests.
Do not share one fixture across test files.

The helper creates a random database through the isolated service's `postgres` database.
It refuses a test URL whose normalized host, port, and database match the production URL.
It treats an omitted default port as port 5432.
The returned `sql` connection supports real queries against the file's database.
The returned `url` identifies only that database.

Register additional connections or store owners with `fixture.register(owner)`.
The owner must expose an async `close()` method.
The fixture closes these owners before it drops only its own database.
Pass `fixture.subprocessEnv()` as the environment for a real subprocess fixture.
It sets the normal `OTTR_DATABASE_URL` to the file's database URL.
This test-only subprocess use does not permit production URL propagation to workers.
Do not print either URL, credentials, or nested driver errors.

### Store schema parity

Use the isolated PostgreSQL test service for the required parity gate:

```sh
OTTR_REQUIRE_PG_TESTS=1 bun test --timeout=20000 src/postgres*.test.ts
```

Set `OTTR_TEST_PG_URL` for each test command to the isolated service URL for your environment.
Keep credentials in the environment, not in source or logs.
Do not add worker-specific environment configuration to the repository.
The connection test accepts PostgreSQL 18 and 19 and refuses 20, as required by [ADR 0017](adr/0017-postgresql-tested-major-19.md).

The gate checks these rules:

- The offline comparison uses every application table and column from SQLite after `ProjectStore.open` completes.
  The initial `SCHEMA` alone does not include all SQLite additions.
  The comparison checks the complete executed PostgreSQL migration schema, not only `pr_review`.
  `applicationSchemaDifferences` excludes only four exact table names.
  `learnings` is a retired SQLite table.
  `sqlite_sequence` holds SQLite engine metadata.
  `project_registry` and `schema_migrations` hold PostgreSQL metadata.
  Do not exclude tables or columns by prefix.
- Real PostgreSQL queries compare the legacy schema after upgrade with the fresh PostgreSQL schema and the fully opened SQLite schema.
  The comparisons check table names, column names, types, defaults, and nullability.
- The legacy scenario starts before migration 4.
  Issue, Jira, and plain tasks retain their prompts and receive `source_issue` values `7`, `C-1`, and null.
  Repeat application preserves explicit provenance values.
  GitHub provenance takes priority over Jira provenance when both reference one task.
- Upgrade and repeat application leave exactly versions 1 through `projectMigrationCount`.
  Each migration and its version record share one transaction.
- Real PostgreSQL queries check `idx_code_scan_alert_task` on `code_scan_alert(task_id)`.
  They also check `idx_code_scan_alert_card_filed` on `code_scan_alert(card_filed_at)`.
  Storage checks insert a complete alert and read its fields through the real database driver.
  An omitted `skipped` value defaults to numeric `0`.
  `skipped=1` is valid.
  `skipped=2` fails the existing CHECK constraint and leaves no invalid row.
- A missing application table or column fails the comparison.
  Fixed-seed properties check generated schema differences.

Without PostgreSQL, an optional run can check the offline gate but cannot prove live parity.
With `OTTR_REQUIRE_PG_TESTS=1`, an absent URL fails rather than skips.
An invalid or unreachable URL also fails.

Preserve all applied PostgreSQL migrations.
If SQLite adds an application table or column, append the required PostgreSQL migration for existing project schemas.
A fresh-schema edit alone does not upgrade an existing database.
Do not rewrite an applied migration or add a duplicate step.

### Proof boundary

The fixture follows these rules:

- If `OTTR_TEST_PG_URL` is absent and `OTTR_REQUIRE_PG_TESTS=1`, the test fails.
- If both variables are absent, PostgreSQL tests skip with an explicit notice.
- If a test URL is present, the test must connect and execute a real query.
- If a URL is invalid or unreachable, the test fails with a safe error.

The compose and CI shape tests check configuration only.
They do not prove a live PostgreSQL connection or schema parity.
Run the required gate above against the isolated service before acceptance.
Claim live parity only after those tests pass.

# Delta mutation gate and idle reviews (OTTR-366)

Approved design, 2026-11-03. This spec is the source of truth. The prompt wording change
in `src/prompts.ts` is approved (AGENTS.md hard stop 3). No new npm dependency.

## Why

Full mutation runs (5 configs, 14964 mutants in the main config alone) failed or broke in the
last three release reviews (OTTR-213, OTTR-314, OTTR-345; each took 3 to 4.5 hours). A release
changes about 330 of about 31400 non-test source lines. Release reviews run a delta gate over
changed lines only. Work turns run no mutation gate (dropped 2026-11-04, see section 2). The
Review button keeps the full run. When the board is idle and
a project shows Review due, the supervisor files the full review card itself.

## 1. The delta gate script

Package script: `"test:mutation:delta": "bun scripts/mutation-preflight.ts && bun scripts/mutation-delta.ts"`.
Usage: `bun run test:mutation:delta <base> [head]`.
The [mutation preflight](mutation-preflight.md) checks resources and the lock before the delta script starts.

- `<base>` required; `[head]` optional, default `HEAD`. The script resolves
  `git merge-base <base> <head>` first, so a moving branch name works as a base.
- Read `git diff -U0 --no-renames <mergeBase>..<head>`. Turn each hunk's added lines into
  `file:start-end` entries: the `+` side start line through start+count-1 (inclusive). A hunk
  with `+0` count (deletion only) gives no range. Deleted files (`+++ /dev/null`) give nothing.
- Ownership: list `stryker*.config.mjs` at the repo root, dynamic-import each, read its
  `mutate` array. Match each changed file against the patterns in order with `Bun.Glob`; a
  pattern starting with `!` excludes; the last matching pattern wins (Stryker semantics).
  A file may belong to more than one config; every owner runs.
- Entries per config: `<file>:<start>-<end>` per hunk. Stryker's range syntax is line based and
  end inclusive (`MUTATION_RANGE_REGEX`, node_modules/@stryker-mutator/core/dist/src/fs/
  mutate-pattern-constants.js: "src/app.js:1-11" mutates lines 1 through 11).
- No entries at all: print `no ranges: no changed file is mutated by a Stryker config` and
  exit 0 without starting Stryker.
- One run for the configs without test files of their own (`bun.testFiles`), and one run
  for each other config (OTTR-1679). The first ones equal `scripts/stryker-base.mjs` except
  for their files, cache, threshold and slots, so they need only one dry run of the whole
  suite. `scripts/mutation-delta.test.ts` fails when such a config gets another option of
  its own. The shared run extends `stryker.config.mjs`, takes the ranges of all these
  configs, and uses no incremental cache. With only one such config, that config runs as it
  is, with its cache. Two limits: an own option that is not `bun.testFiles` needs a run of
  its own only after this rule is extended, and the bun runner loads every mutated file
  before the tests, so a shared run can count a few more mutants as static.
- Run them one at a time, sequentially (the mutation lock in
  `scripts/stryker-load.mjs` serializes real Stryker runs; `scripts/stryker-base.mjs` takes it only
  under a Stryker-shaped argv (`isStrykerRun`), so this script's plain config import holds no
  lock and each Stryker child takes it itself — OTTR-366's deadlock fix):

  ```
  <repo>/node_modules/.bin/stryker run <wrapperConfig>
    --mutate <entry>,<entry>,...
  ```

  The run uses the config's incremental cache (OTTR-1487; before it, every run had
  `--force`). The shared run uses none. Stryker 10 reuses a cached verdict only under the proven rerun rules and the
  cache guard (docs/specs/mutation-cache.md, "Rerun rules" and "Cache guard"), and it keeps
  the cached mutants outside the `--mutate` ranges (`IncrementalDiffer`, "old mutants that
  didn't run this time around aren't forgotten"). So a release review measures only the
  new or changed mutants of its ranges.

  Cache invalidation: the differ cannot see a change that alters verdicts without a source
  or test diff. Before the first Stryker run, the gate lists the changed paths of the range
  (`git diff --name-only -z --no-renames <mergeBase>..<head>`, deleted files included).
  When one of them matches a rule below, the gate deletes every
  `reports/stryker-incremental*.json` file (each config's cache and its guard sidecar), so
  every config of this gate starts cold:

  - a root file of the guard's environment hash (`ENV_ROOT_FILES` in
    `scripts/stryker-cache-guard.mjs`): `bun.lock`, `package.json`, `bunfig.toml`,
    `tsconfig.json`. The Stryker and runner versions change only through `package.json` and
    `bun.lock`.
  - a root `stryker*.config.mjs`.
  - a shared Stryker module (`GUARD_MODULES`): `scripts/stryker-base.mjs`,
    `scripts/stryker-load.mjs`, `scripts/stryker-cache-guard.mjs`.
  - a test fixture: any path with a `fixtures/` or `__fixtures__/` directory segment. Tests
    read these files through `fs`, so the guard's import closure does not see them.

  The gate prints `mutation delta gate: <path> changed, removed <n> incremental cache
  file(s)` to stderr, with the first matching path. A delete failure exits 2. A range with
  no match keeps the caches. A range with no owned ranges starts no Stryker run and deletes
  nothing.

  The drop stays full by design: a dependency change can change the behavior of any test,
  so it can change every verdict the caches hold. With the static mutants ignored, no
  static verdict exists to invalidate, so the drop invalidates exactly the verdicts a
  dependency change can affect. One cost (2026-12-24): Stryker saves a partial incremental
  report when a run is interrupted, and the next delta run deletes it again, so an
  interrupted gate starts over.

  Limit: the delete reaches only the worktree. The board cache (docs/specs/mutation-cache.md)
  keeps the old copy of a config that this gate did not run, because the copy-back copies
  only newer files. The guard's environment hash cold-starts that copy at its next run for
  every rule above except the fixture rule. After a fixture change, the operator runs the
  full review of the owning config with `--force` (the guard's residual limit).

  Operator check: a work turn runs no Stryker (AGENTS.md), so the tests prove the rules with
  a fake Stryker spawn. To check the real path, run `bun run test:mutation:delta <tag>` twice
  on a review worktree: for each config that runs alone, the second run logs Stryker's
  `Incremental report:` with reused mutants and takes less time. Then, on a scratch branch, commit a change to a file under
  `src/fixtures/` and run the gate again: it prints the removed line, and Stryker logs no
  `Incremental report:`, because no cache is left.

  `--mutate` is a single-valued CLI option with a comma `list` splitter (stryker-cli.js), so
  repeated flags overwrite each other: the entries go into one comma-joined value. Linux
  allows 131,072 characters for it, and the longest real range (v0.5.0 to v0.6.0) needs
  40,312 in the shared run. The JSON
  report path has no CLI form (commander registers no `--jsonReporter` flags), so the script
  writes a wrapper config next to the real one, runs it, and removes it afterwards:

  ```js
  import base from "<real config as a file URL>";
  export default {
    ...base,
    reporters: ["clear-text", "json", "progress"],
    ignoreStatic: true,
    jsonReporter: {
      fileName: "<osTempDir>/ott-delta-<configName>-<randomUUID>.json",
    },
  };
  ```

  Reporters: the wrapper must keep `progress` in its reporter list. The spread replaces the
  base reporters, and a list without `progress` leaves the board without progress lines for
  the whole run (the global mutation rule requires `progress` in every reporter list).

  Static mutants (2026-12-24): the wrapper sets `ignoreStatic: true` (Stryker 10; it needs
  `coverageAnalysis: "perTest"`, which every run config has). A static mutant runs the whole
  dry-run suite once per mutant: the v0.6.0 range holds 275 static mutants in the git config
  alone, about 8 minutes each at 2 slots, roughly 18 hours for one config. With the flag,
  Stryker marks each static mutant `Ignored` with the status reason
  `Static mutant (and "ignoreStatic" was enabled)` and does not run it; a hybrid mutant
  (static, but with perTest coverage) still runs its covering tests. The gate counts each
  ignored static mutant on a changed line into a separate count and prints
  `mutation delta gate: static mutants ignored: N (not run)` on stderr, also at 0, so the
  reviewer sees the policy ran. A skipped mutant counts neither as tested nor as a
  survivor: the delta gate therefore does not report a surviving static mutant on a changed
  line. The Review button's full run still tests static mutants.

  The report is the mutation-testing-elements schema: parse `files[<path>].mutants`, each
  with `status`, `mutatorName`, `replacement` and `location.start.line`.

  `tmpdir()` is machine-global and the board runs several delta gates in parallel worktrees,
  so a fixed report name let one gate read a report another card's run had written in
  between (OTTR-479: a verdict from a foreign diff, with no error). The file name therefore
  carries one `crypto.randomUUID()` per config run, and the gate deletes the report right
  after reading it, on every exit path: no stray report survives a finished run. A crashed
  run leaves its own report unread, and the gate exits 2 with `Stryker left no report`
  instead of blessing a stale verdict (OTTR-474).

  The report is the mutation-testing-elements schema: parse `files[<path>].mutants`, each
  with `status`, `mutatorName`, `replacement` and `location.start.line`.
- Gate verdict per mutant: its start line lies inside one of that config's ranges and its
  status is `Survived` or `NoCoverage` → failure. `Timeout` counts as detected, like today.
  Every config runs `coverageAnalysis: "perTest"` (the bun test runner reports which tests
  reach each mutant), so `NoCoverage` appears whenever a changed line has no covering test,
  and the gate fails on it.
- Exit codes: `0` pass or no ranges; `1` gate failure (any survivor or no-coverage mutant);
  `2` environment failure (bad arguments, git failure, config load failure, Stryker crash or
  a missing report file). Stryker's own exit code is ignored when a report file exists: a
  threshold break must not mask the gate's own verdict.
- Stdout report, stable for agents to quote:
  - failure: `mutation delta gate: FAILED (N survivors)` then one line per mutant:
    `file:line [mutatorName] replacement (status)`.
  - pass: `mutation delta gate: passed (M mutants tested in changed lines, 0 survivors)`.

## 2. Work turns

Dropped 2026-11-04: a normal work turn runs no Stryker run at all, also not the delta gate.
Reason: each work turn waited for the per-worker mutation lock (`scripts/stryker-load.mjs:82`)
and loaded the machine while it held it. The release review finds the survivors in each
card's lines. Only release reviews run the delta gate (section 3); the Review button and
architecture work run the full run (section 4).

## 3. Release reviews

Replace the full mutation run with `bun run test:mutation:delta <last release tag>` (the tag
the release updates, `git describe --tags --abbrev=0 --match 'v*'`; the repo's first commit
when no tag exists). A survivor without a reason is a finding. Timed-out mutants count as
detected, the same as the full run.

Time bound: a release review's delta gate is planned against a 24 hour wall-clock
expectation. The gate prints its duration (`mutation delta gate: <n> config(s) in <r> run(s), <s>s`);
a run past the bound is investigated before its verdict is quoted, not blessed. The bound
is an expectation, not a proven fact: the full gate has not completed on a v0.6.0-sized
range yet.

Measured on the `v0.5.0..45b9afff` (v0.6.0) range on 2026-12-24, one config of fourteen
(run stopped by the operator at about 45 minutes to free the slot): the git config's dry
run took 25 minutes 18 seconds (10,398 tests), its 2,191 non-static mutants ran in about
14.5 minutes at 6 slots, and the next config (insights) started 40 minutes after the gate
start. Size: the range holds 41,662 in-range mutants over the fourteen run configs
(instrumenter probe at the release commit, 2026-12-24), 11% of them static in the git
config, so the wrapper's `ignoreStatic` skips them and the gate prints their count.

Until 2027-01-01 each owning config had a run of its own, and ten of the fourteen repeated
the dry run of the whole suite. The release round of v0.6.0 took 4.3 hours that way
(2026-12-25). Since OTTR-1679 these ten share one run.

## 4. Full reviews

The Review button and the idle-started review keep the full run (`bun run test:mutation`) and
the break thresholds. Nothing here lowers or removes a threshold or shrinks a mutate set.

## 5. Prompts

`reviewBody` (src/prompts.ts) gains a `kind: "release" | "review"` parameter.

- `kind: "review"` (reviewPrompt: the Review button and the idle-started review): the
  mutation sentence stays as today (full run).
- `kind: "release"` (releasePrompt): the sentence names the delta gate instead: run the
  project's full verification from AGENTS.md, but run the delta mutation gate
  (`bun run test:mutation:delta` over the last release tag, as AGENTS.md says) instead of the
  full mutation run; a surviving or uncovered mutant on a changed line is a finding unless the
  report says why it cannot change behavior. The architecture-and-test-quality sentence stays.

`prompts.test.ts` "the Review button and Create release run the same review" now asserts the
shared body plus exactly the one differing sentence.

## 6. Review due counter

`src/scheduler.ts` gains `lastFullReviewBase(tasks)`: the frozen base of the newest done,
non-cancelled review card with `releaseVersion === null` (same `Pick` shape as
`lastReviewBase`; a release card never moves it). `src/server.ts` `refreshArchReview` counts
the due badge from `lastFullReviewBase`. Every other `lastReviewBase` call site stays: the
arch-review route's commit context and the turn's `OTTR_ARCH_REVIEW` delta keep the
release-aware base, so late-commit detection and release notes do not change.

## 7. Idle auto-start

Global setting `idleReviews`, UI label "Run due reviews while idle", default on.

- `src/server.ts` `shared` gains `idleReviews: boolean` initialized `true`. `POST /api/settings`
  accepts `idleReviews`: a boolean, else `400 idleReviews must be a boolean`; it writes
  `shared`, returns it in the response body, and `saveConfig` persists it. Boot parse accepts a
  stored boolean, same pattern as `reviewCheck` (src/app.ts ~1330). The state payload exposes
  it for the UI.
- Input clock: `src/app.ts` keeps `lastInputAt` in memory. `api()` stamps it for every non-GET
  request that reaches a handler, after the walls. It initializes to `Date.now()` at
  `createApp`, so a board restart counts as input and never starts a review at once. The clock
  is injectable for tests (`now` in deps, default `Date.now`), used only by the idle logic.
- `idleReviewTick()` lives in app.ts and joins the returned app handles next to
  `alateProvisionTick`; `src/server.ts` runs it every 5 minutes like the alate tick. It files
  a card when all of these hold:
  1. `deps.shared.idleReviews` is on;
  2. `now - lastInputAt >= 2 hours`;
  3. `anyTurnActive()` is false (no preparing or running turn on any project);
  4. no auto-started review is live: the tick remembers the card id it filed last; while that
     task exists and is not done or cancelled, it files nothing new (in-memory only);
  5. the project shows Review due: entry `archReview.due` true and `archReview.running` false
     (cheap pre-filter from the refreshed entry), and
  6. `reviewBlocked(e.store.listTasks())` is null.
  The first project in map order that passes wins; none passes, the tick returns silently.
- Filing path: extract the body of `POST /api/projects/:project/arch-review` into a helper in
  app.ts shared by the route and the tick. The helper keeps the R1-8 ordering (git spawns
  before the guard; guard and `createTask` in one synchronous block), resolves the target,
  recomputes `archReviewDelta`, and for the tick only files when
  `archReviewDue(delta, cap, reviewed)` holds (`requireDue` option; the manual route files
  without that check, as today). Both call `deps.schedule()`.

## 8. Marker and Review button

Unchanged. `ARCH_REVIEW_MARKER` stays; the manual route behaves as today.

## 9. Docs

- `docs/ARCH-REVIEWS.md`: the "When a review starts" section gains the idle auto-start rule
  and its conditions; the gates item distinguishes release reviews (delta gate over the last
  release tag) from full reviews (full run); a short paragraph names the delta gate script.
- `README.md`: the settings table gains a row for "Run due reviews while idle" (default on)
  with a pointer to docs/ARCH-REVIEWS.md, matching the table's style.
- AGENTS.md is local-only: the work turn reports the new step-3 text and the new Review
  section text for the user to apply.

## 10. Case study: a survivor that is real (OTTR-474)

The delta gate over OTTR-453 reported `src/memory.ts:85 [ConditionalExpression] false` as Survived twice, while the hindsight test in `src/memory.test.ts` seemed to kill exactly that change by hand. The investigation found no harness fault. The report line hides three distinct mutants: for a condition `a || b`, Stryker's ConditionalExpression mutator emits `true` and `false` for the whole disjunction, `false` for the left operand, and `false` for the right operand (`node_modules/@stryker-mutator/instrumenter/dist/src/mutators/conditional-expression-mutator.js`). The survivor was the right-operand mutant: `res.status === 401 || false` behaves like `res.status === 401 || res.status === 403` for every HTTP status except 403, and the killing test sent only 401 and 500.

Evidence: the JSON report gives each mutant's span, and the survivor's span (line 85, columns 27–45) is exactly `res.status === 403`. Stage 1 ran `memory.test.ts` among 6 selected test files and all passed, so the verdict was honest; the same verdict reproduces by hand-applying `401 || false` and running the harness. Hand-applying the whole condition as `false` fails the test, which is what the earlier hand check had done — a same-text twin, not the survivor. Adding a 403 case that asserts the original reason (`rejected the key (HTTP 403)`) makes the harness kill the survivor in stage 1.

Rules from this case:

- Triage a survivor by its span, not by its report line: read `location.start`/`end` from the JSON report, reconstruct the mutated expression, and name the input that distinguishes it from the original.
- A hand check of a same-text twin proves nothing about the survivor. For a ternary over `a || b`, the killing test must exercise the right operand alone.
- Stage verdicts are process exit codes. Under a loaded host, a stage-2 test timeout can turn a real survivor into a Timeout, which counts as a kill: read the report's `statusReason` before quoting a verdict.
- Environment: `src/gitHosts.test.ts` ("a native start keeps keys outside the Ottr checkout") fails in any checkout whose parent directory is the OS temp dir, because its `mkdtemp` home lands inside `resolve(repo, "..")`. Run gates from a checkout outside the temp tree.

## Acceptance checks

1. Script test: a fixture git repo with a base commit and a change on known lines yields
   exactly those `file:start-end` entries per config; a change only in test files or docs
   yields no ranges and no Stryker spawn.
2. Real delta run (manual, temp fixture): a planted surviving mutant exits 1 and names file,
   line, mutator, replacement; after a killing test is added, it exits 0.
3. `lastFullReviewBase` test: a done release after a done full review does not move the base;
   a done full review does.
4. Supervisor tests: with the setting on, the review starts only when every condition in 7
   holds; it stays off at 1h59m of silence, with a running turn, with an open review, with
   another auto review live, after a restart, and with the setting off.
5. UI: rendered proof (screenshot) of the new Settings switch.
6. `bun run check` and `bun test` exit 0. The delta gate is measured on `v0.2.0..a6f601f` and
   the time goes in the turn report.

## Non-goals

No threshold changes (they stay on the full run). No changes to `mergeHold` or
`findingsHold`. No release-blockers-as-findings change (OTTR-365). No persistence of the
input clock. No new npm dependencies.

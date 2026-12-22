# Stryker mutation cache kept between review runs

Status: draft (OTTR-1444). Covers the board-side persistence of the Stryker
incremental caches. OTTR-1486 adds the proven rerun rules and the cache guard
(sections "Rerun rules" and "Cache guard").

## Problem

Every Stryker config writes one incremental cache
(`reports/stryker-incremental-<config>.json`, `scripts/stryker-base.mjs`). Git
does not track the file and `.gitignore` does not list it. A review or release
turn runs Stryker in the card's fresh worktree, so the cache lands there and
the board deletes the worktree after the card. Every Review button run and
every release review starts cold, and the incremental mode saves nothing.

The caches are not tracked in git (docs/ARCH-REVIEWS.md said so; that text was
wrong and this change fixes it). Git as the working store was rejected: review
turns cannot commit, the files are large and change often, and parallel cards
would conflict on them. The board cache stays the working store. Git keeps
only a backup snapshot that the server commits (OTTR-1488, "Git snapshot"
below).

## Goal

A review run reuses the verdicts of the last review run on the same project.

## Behavior

1. The board keeps one cache folder per project in the server-only project
   state: `<serverDir>/mutation-cache/` (compose:
   `<OTTR_SERVER_DATA_DIR>/<project>/mutation-cache/`; native:
   `<project>/.tasks/mutation-cache/`). `ProjectStore.mutationCacheDir` holds
   the path. The server-only dir is the fork mirror cache's dir; a worker
   cannot write it (docs/specs/server-only-project-state.md), so a turn cannot
   poison the seed directly.
2. Seed (before a review or release turn's first run): the board copies each
   `stryker-incremental*.json` file from the cache folder into the worktree at
   `reports/`, when the worktree copy is missing or older than the saved file.
   The copy preserves the saved file's mtime, so "newer" stays decidable
   without stored state. Work turns get no seed.
3. Copy-back (after a review or release turn settles, before its worktree is
   removed, and before the settle's untracked-file sweep): the board copies
   each direct child of the worktree's `reports/` whose name matches
   `stryker-incremental*.json` into the cache folder, when the file is newer
   than the saved copy (or the cache folder has no copy yet). The sweep runs
   only after the copy-back: on the project's first review the seed ran
   nothing, so no git exclude hides the file yet, and the sweep would erase
   the run's only copy. The write is atomic (temp file, then rename), so a
   concurrent copy-back of a parallel review card cannot tear a file; the last
   writer wins.
4. The copy-back accepts only regular files (lstat semantics, no symlink
   followed at any path component below the worktree anchor; the `reports/`
   dir itself is listed through the anchored walk, so a planted symlink there
   refuses the listing with one bounded log line instead of naming what it
   points at), only direct children of `reports/`, only names that match
   `stryker-incremental*.json`, and only files of at most 128 MiB
   (`MUTATION_CACHE_MAX_BYTES`, see "Cache size cap" below). A refused file
   is not copied. The card log names it with its reason, and a file over
   the cap also with its size: `! mutation cache: refused <name>: <size>
   bytes, larger than <cap> bytes`. The seed names an oversized saved file
   the same way.
5. The seed adds `/reports/stryker-incremental-*.json` to the repo's
   `.git/info/exclude` (`ensureGitExclude`, the code-scan alerts file's
   mechanism) when the cache folder held files to transfer. An empty folder
   needs no git spawn, and the project's first-ever review relies on the
   copy-back's position before the sweep; from the second review on, the
   exclude keeps the seeded files out of git status.
6. A seed or copy-back failure never blocks the turn: the cache degrades to
   today's cold start and the card log names the failure.

## Boundaries and error cases

- The cache folder is server state: plain `fs` with lstat checks on the cache
  side; the worktree side reads and writes through the `confine.ts` anchored
  helpers (`trustedAnchor(worktreePath)`), so a planted symlink or FIFO at
  `reports/` or below is refused, never followed.
- A missing worktree or a missing `reports/` dir is a no-op, not an error
  (husks, cancels, and never-run turns are routine).
- The mtime comparison needs a strictly newer file. A seeded file the turn
  never rewrote keeps the saved file's mtime, so an old saved cache is kept
  when the turn writes no newer file.
- Killed runs park the card with the worktree in place, so a killed run's
  cache reaches the folder at the card's next turn end or through the cancel
  disposal. A run killed and immediately closed without either path loses its
  cache; that is today's behavior.
- Review and release cards only (`isReview` with a base). Interview, grill,
  scout, sweep, board-check, retro and validation cards run no mutation gate
  and get neither seed nor copy-back.

## Acceptance checks

- A test runs a review-turn sequence with a real git worktree: seed, a turn
  that writes a newer cache file, copy-back, and a second review turn that
  receives the saved file and the git exclude (the exclude line in the
  common `info/exclude`, the seeded file invisible to `git status`).
- A test runs the real `quarantineUntracked` over a real worktree: the
  project's first review (empty cache folder, no exclude yet) still saves its
  cache, because the copy-back runs before the sweep.
- Tests prove that the copy-back refuses a symlink (one at a cache file and
  one planted at `reports/` itself, whose target it never names), a file
  outside `reports/` (a nested dir is not a direct child), a non-matching
  name, and an oversized file, and that a work turn gets no seed.
- An old saved cache is kept when the turn writes no newer file.
- A test deletes neither the cancel's copy-back nor the exclude call: the
  cancel saves a cache file the settle never copied, and the sequence fails
  without the exclude (each drill run red before the fix landed).
- `bun run check` and `bun test --timeout=20000` pass.

## Git snapshot (OTTR-1488)

A new board, or a board whose cache folder is lost, starts its next review
warm from a snapshot in git. The user decided on 2026-12-20: the board cache
plus a git snapshot after each full review.

### Behavior

1. Trigger: a Review button card (`kind === "review"`, no release version)
   settles with the `answered` outcome. The review prompt (AGENTS.md "Review")
   reports `answered` only when every gate exits 0, the full
   `bun run test:mutation` included, so `answered` is the "all configs green"
   signal. A `needs_you` review, a release or delta review, a killed run and
   every other card kind make no snapshot.
2. The snapshot step runs after the copy-back of the same settle, so it sees
   the board cache that this run just saved.
3. Content: each file of the board cache folder that the seed accepts
   (regular file, name `stryker-incremental*.json`). A file larger than
   10 MiB (`MUTATION_CACHE_SNAPSHOT_MAX_BYTES`, gate assumption) is refused:
   the card log names it with its size, and the other files still go in. The
   card log records the size of each committed file. The turn config's cache
   (about 70 MB) is over this cap, so the snapshot never holds it: a lost
   board cache starts the turn config cold.
4. Path: `.mutation-cache/<name>` in the repo root
   (`MUTATION_CACHE_SNAPSHOT_DIR`).
5. Commit path: the server's own commit path (gate assumption), the same as
   the rules-interview landing (`landFileOnTarget`, OTTR-1365). The new
   `landFilesOnTarget` (src/worktree.ts) builds one plumbing commit on the
   target branch with a temporary index, so the main checkout's HEAD never
   moves outside the guarded `update-ref`. Then it checks out the
   snapshot dir from the new commit into the main checkout, so `git status`
   stays clean. One commit per review, subject
   `chore: snapshot the Stryker incremental caches`, with one body line per
   file and its size. A tree with no change makes no commit.
6. Push: an `origin/<branch>` target is pushed from the server
   (`serverMergePush`), like the rules-interview landing. A failed push sets
   `mainUnpushed`, and the supervisor's repair retries it.
7. Skip cases, each with one card-log line and never a park (the review
   result stands): no target branch, a PR-mode or protected target (the board
   never pushes main there), an empty board cache, a main checkout that is
   not on the target or not at `origin/<branch>`, and any git error.
8. Seed fallback: the seed reads `.mutation-cache/` from the review worktree
   (the worktree checks out the target, so it holds the latest snapshot). For
   each name that the board cache folder does not hold, it copies the
   snapshot file into `reports/` when the worktree has no copy there. A name
   that the board cache holds always seeds from the board cache: the board
   cache is the working store and is never older than the snapshot that the
   board made from it. The worktree side reads through the `confine.ts`
   anchored helpers, with the same checks and size cap as the board cache.
9. Stryker ignores `.mutation-cache/` (`ignorePatterns` in
   `scripts/stryker-base.mjs`), so the sandbox copy stays small.

### Risks

- A merged card can change `.mutation-cache/` on main. A poisoned snapshot
  can mark mutants as killed and hide survivors. The snapshot seeds only a
  name that the board cache does not hold, so only a new or lost board cache
  reads it, and the change shows in the card diff.
- Repo growth: each review commits up to the configs' files (about 7 MB per
  area). A review whose caches did not change commits nothing.
- A snapshot commit can land on main while a merge turn rebases. The merge
  turn's own `origin/main` ancestor check (AGENTS.md, merge turn step 5) sees
  the new commit and rebases again.

### Operator check

The tests prove the behavior with fixture files, because a work turn runs no
Stryker. To check the real path, the operator clicks Review on a project with
green gates. Then the operator confirms that `git log -1 -- .mutation-cache`
on the target shows the snapshot commit with the file sizes. Last, the
operator empties `<serverDir>/mutation-cache/`, clicks Review again, and
finds the line `seeded from the git snapshot` in the card log.

### Acceptance checks

- An empty board cache seeds from the git snapshot in the worktree.
- A board cache file wins over the snapshot file with the same name.
- The snapshot commit happens only after an `answered` Review button run:
  a `needs_you` review, a release review and a work turn make none.
- `landFilesOnTarget` lands the files on a real repo, keeps the main
  checkout's `git status` clean, makes no commit for an unchanged tree, and
  refuses a main checkout that is not on the target.
- A file over the cap is refused and the others commit.

## Cache size cap (OTTR-1527)

The baseline run of `stryker.turn.config.mjs` on main 644ef3743 (13,534
mutants) wrote `reports/stryker-incremental-turn.json` at 73,532,356 bytes.
The old 50 MiB cap (OTTR-1444) refused it, so no review updated the turn
cache. The other caches measured 29 MB (git), 27 MB (integrations), 6.3 MB
(update-image), and 3 MB (release).

Choice: raise the seed and copy-back cap to 128 MiB. Keep the 10 MiB
snapshot cap. 128 MiB gives about 1.8 times the measured turn cache. The
server holds one file in memory during a copy, so the cap also bounds that
memory.

Alternatives considered:

- Split the turn area. Rejected: `src/turn.ts` alone holds the 13,534
  mutants. A split must cut one file into line ranges, and the exactly-once
  check in `scripts/stryker-areas.ts` counts whole files.
- Store the cache compressed. Rejected: Stryker reads plain JSON, so the
  seed and the copy-back must decompress and compress each file. That adds
  code for a size that the raised cap already accepts.

Risk: when `src/turn.ts` grows past about 128 MiB of cache, the copy-back
refuses the file again. The card log line names the file and its size, so
the operator sees the refusal and can raise the cap.

## Non-goals

- Git as the working store (rejected, see Problem).
- A snapshot from a release review, a delta review, or a work turn.
- A `--force` run in the release delta gate. The delta gate now reuses the
  cache (docs/specs/mutation-delta.md, section 1).
- Cache eviction or pruning: the folder holds at most the configs' files
  (about 7 MB per area).
- Sharing caches across projects: one folder per project, keyed by the
  project's server dir.

## Rerun rules (proven, OTTR-1486)

Stryker 10.1.1 (`IncrementalDiffer`) with `@hughescr/stryker-bun-runner`
1.8.3 and `coverageAnalysis: "perTest"`. The key of a cached mutant is its
file, mutator, replacement, and location. The key of a cached test is its
file, its start position, and its name. Stryker reuses a cached result when
these conditions are true:

- The diff of the file (diff-match-patch over the stored source) does not
  touch the mutant's own range. Stryker moves the location of every other
  mutant and reuses it.
- A Killed mutant: at least one killing test is "same" (same key, and the
  diff of its test file does not touch the test's range).
- A Survived, NoCoverage, or Timeout mutant: no covering test is "added"
  (new key, or a test range that the diff touched).

The fixture proof (`scripts/stryker-incremental.proof.test.ts`) pins each
case. Without the guard, the results are:

| Case | Mutants that run again | Stale verdict |
|---|---|---|
| No edit | none | no |
| Edit of a mutated line | only the mutants whose own range holds the edit (the enclosing block) | yes: a Survived `ConditionalExpression` on the same line stays Survived, but the edit makes it killable |
| Edit of an unrelated line in the same file | none (locations move) | possible, same class as above |
| Edit of a covering test | the mutants that the test killed or covers | no |
| Edit of a test that covers other mutants | only that test's mutants | no |
| Edit of a test file outside every test body (top-level code, hooks) | none | yes, when tests use that code |
| Edit of a test title line | the mutants of the test above it | yes: the runner reports each test start one line late, so the diff gives the title line to the previous test |
| Edit of an imported module that Stryker does not mutate (fixture, helper) | none | yes: a Survived `EqualityOperator` stays Survived, but the edit makes it killable |
| Lockfile or dependency change | none | yes, when the dependency changes behavior |
| No edit, but the set of covering tests changes (time- or order-dependent coverage) | the mutants that got an added covering test, or lost their killing test from the coverage | no (extra work only) |

The 2026-11-06 observations (f945b0a, warm main cache):

- The 5 Survived mutants on the edited `src/webpush.ts` line were reused
  because the edit was outside their own ranges. This is the "edit of a
  mutated line" row: Stryker reuses by range, not by line or by file.
- The 58 results that a run with no edit dropped across `scheduler`,
  `store`, `orphans`, `webpush`, and `session` match the last row: those
  files have timer-, retry-, and order-dependent code paths, so the perTest
  coverage of a mutant differs from one dry run to the next. A changed
  coverage set makes Stryker run the mutant again. [INFERENCE: the
  2026-11-06 per-file diffs are not kept, so the attribution of each of the
  58 results cannot be replayed. The fixture proves the mechanism.] Dropped
  results are extra work, not stale verdicts.

## Cache guard (OTTR-1486)

Each Stryker config gets its incremental options from
`incrementalCache(<name>, import.meta.url)` in
`scripts/stryker-cache-guard.mjs`. On a Stryker run, the guard prunes the
cache before Stryker reads it, so that a stale verdict cannot be reused. The
guard trades precision for soundness: it can run more mutants than the
change needs, but it does not keep a result that the change can affect
through a file that it checks.

1. A sidecar file `reports/stryker-incremental-<name>.guard.json` (version,
   environment hash, and the sha256 of each file in the import closure of
   each test file) records the tree that the cache belongs to. The name
   matches the board's `stryker-incremental*.json` seed and copy-back
   pattern, so the board keeps the pair together.
2. Cold start: when the sidecar is missing, cannot be read, or has a
   different version, or when the environment hash changed, the guard
   deletes the cache and the sidecar. The environment hash covers
   `bun.lock`, `package.json`, `bunfig.toml`, `tsconfig.json`, the config
   file, `scripts/stryker-base.mjs`, `scripts/stryker-load.mjs`,
   `scripts/stryker-cache-guard.mjs`, the installed versions of
   `@stryker-mutator/core` and `@hughescr/stryker-bun-runner`, and
   `bun --version`.
3. Mutated file: when the current text of a file differs from the source in
   the cache, the guard removes the file from the cache. All its mutants run
   again.
4. Test file: when any file in the import closure of a test file changed
   (the test file itself, a module that it imports through relative
   `import`, `export ... from`, `import()`, or `require()`, transitively, and
   the `bunfig.toml` preload files and their closures), the guard removes the
   test file from the cache. Its tests count as added, so every mutant that
   one of them killed or covers runs again.
5. After the prune, the guard writes the sidecar for the current tree. At
   process exit, when Stryker wrote the cache during the run, the guard
   writes the sidecar again, so test files that the run found first are in
   it.
6. A run logs one line per config: `stryker-cache-guard: <file>: ...` with
   the action and the removed files.

The first run of each config after this change starts cold, because no
cache has a sidecar yet.

### Residual limits

- Data that a test reads at run time through `fs` (not through an import),
  scripts that a test starts by path, environment variables, and the clock
  are not in the import closure. After a change to such a file, run the
  config with `--force`. The release delta gate deletes the caches when the
  range touches a `fixtures/` or `__fixtures__/` folder
  (docs/specs/mutation-delta.md). For the other run-time inputs (environment
  variables, the clock, files outside a fixtures folder), the operator still
  runs `--force`.
- A change of the time- or order-dependent coverage only adds work.

### Operator check

The proof runs real Stryker on a small fixture outside the repository, so
the default `bun test` run skips it. Run it with:

    OTTR_TEST_STRYKER_PROOF=1 bun test --timeout=300000 scripts/stryker-incremental.proof.test.ts

The real check on the project: run one area config twice, for example
`bunx stryker run stryker.vm.config.mjs`, edit one line in a file that the
area mutates, and run it again. The guard line in the log names the removed
files.

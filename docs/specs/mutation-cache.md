# Stryker mutation cache kept between review runs

Status: draft (OTTR-1444). Covers the board-side persistence of the Stryker
incremental caches.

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
   `stryker-incremental*.json`, and only files of at most 50 MiB. A refused
   file is logged with its reason and is not copied.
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
   card log records the size of each committed file.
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

## Non-goals

- Git as the working store (rejected, see Problem).
- A snapshot from a release review, a delta review, or a work turn.
- Any change to the release delta gate's `--force`
  (scripts/mutation-delta.ts): a release always measures fresh.
- Cache eviction or pruning: the folder holds at most the configs' files
  (about 7 MB per area).
- Sharing caches across projects: one folder per project, keyed by the
  project's server dir.

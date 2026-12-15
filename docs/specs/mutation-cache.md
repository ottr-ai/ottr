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
wrong and this change fixes it). Committing them was rejected: review turns
cannot commit, the files are large and change often, and parallel cards would
conflict on them.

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

## Non-goals

- Committing the cache to git (rejected, see Problem).
- Any change to the release delta gate's `--force`
  (scripts/mutation-delta.ts): a release always measures fresh.
- Cache eviction or pruning: the folder holds at most the configs' files
  (about 7 MB per area).
- Sharing caches across projects: one folder per project, keyed by the
  project's server dir.

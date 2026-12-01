# The packed-refs lock vs the commit helper (OTTR-1400)

A work turn can commit with the commit helper (`commit.draft()` then `draft.commit()`)
in every project after the main checkout guard prepared the project (OTTR-1365). No
turn parks because of the guard layout. Status: implemented here.

## Fault

The guard layout made `.git` a closed dir (root-owned 0750, group traverse-only) and
moved `packed-refs` behind a symlink: `.git/packed-refs -> ottr-packed/packed-refs`,
with `.git/ottr-packed` sticky (1770) so the git CLI can take and drop its
`packed-refs.lock` there.

- The git CLI's lockfile API resolves symlinks before it creates `<file>.lock`, so a
  CLI ref transaction locks `.git/ottr-packed/packed-refs.lock`. That is why the
  OTTR-1365 probes with the git CLI passed.
- The commit helper's ref update is native code in omp 19.1.1
  (`pi_natives.linux-x64-*.node`, gix-ref 0.65.0, gix-lock 23.0.1). gix-ref builds the
  lock path without symlink resolution: `packed_refs_path()` is
  `common_dir_resolved().join("packed-refs")` and the lock is that path with the
  extension `lock` (gix-ref 0.65.0 `src/store/file/packed.rs:51-59`). The lock is
  therefore `<project>/.git/packed-refs.lock`, inside the closed `.git`. The turn uid
  cannot create it, and the helper fails with gix-ref's
  `Error::PackedTransactionAcquire` ("The lock for the packed-ref file could not be
  obtained", `src/store/file/transaction/prepare.rs:454`).
- gix-ref opens that packed transaction for a normal commit even when the branch is a
  loose ref: with a packed-refs file present and an edit that carries an expected
  previous value (every commit on a branch), `needs_packed_refs_lookups` is true and
  the code opens a packed transaction, which locks packed-refs
  (`prepare.rs:255-336`, `packed/transaction.rs:268`). The block is skipped only when
  no packed-refs file and no `packed-refs.lock` exist (the condition at
  `prepare.rs:255-257`).

VELV-316 (2026-12-01 05:06 UTC, worker-a) was the first live hit: two failed
`d.commit(...)` calls, the turn parked and asked the operator for a chmod. velvarr and
alate carry the layout; every other project gets it at its next run.

## Measured repro (2026-12-01, this host, omp 19.1.1)

A scratch repo with the exact layout (owner-write denied on `.git`,
`refs/heads`; symlink `packed-refs -> ottr-packed/packed-refs`; sticky
`ottr-packed`; `refs/heads/ott` turn-writable), the commit step of
src/canaryTurn.ts run as the writing user through the installed omp package
(`src/commit/selective/draft.ts` + `apply.ts`, the real helper path, no model):

- Layout as OTTR-1365 shipped it: the helper fails with
  `git commit: The lock for the packed-ref file could not be obtained`. The git CLI
  cherry-pick in the card worktree concludes cleanly.
- packed-refs unpacked into loose refs and the symlink removed (`.git` still closed):
  the helper succeeds. The git CLI fails instead: `error: Unable to create
  '.../packed-refs.lock': Permission denied`. Git's files backend locks packed-refs
  for ref transactions even when no packed-refs file exists (an update with an
  expected old value must verify against both stores atomically), so removing the
  file only moves the fault from the helper to the CLI.
- `.git` sticky group-writable (1770), symlink kept, packed-refs root-owned and
  read-only: the helper succeeds (repeated four times), the CLI cherry-pick
  concludes, `git update-ref refs/heads/main` is refused
  (`refs/heads/main.lock: Permission denied`).

Write paths the helper uses (read from the installed package sources, then measured):
the private index `<worktree gitdir>/omp-commit-*.index`, `applyPatch`/`writeTree`
against that index, the loose ref lock under `refs/heads/ott` (turn-owned), the
branch reflog under `logs/refs/heads/ott` (turn-owned), the HEAD reflog and
`HEAD.lock` in the worktree gitdir (turn-owned), `COMMIT_EDITMSG` in the worktree
gitdir (turn-owned). The only write inside the common `.git` is the packed-refs lock
of the gix transaction. Everything else already works in the closed layout.

## Candidates judged

1. **No packed-refs file at all** (the operator's first recommendation). The daemon
   unpacks packed-refs into loose refs once, removes the symlink and `ottr-packed`,
   and keeps the file away. Rejected by measurement: the git CLI takes
   `.git/packed-refs.lock` for its ref transactions even with no packed-refs file,
   so every CLI commit, cherry-pick and merge in a card worktree fails against the
   closed `.git`. The interim fallback this card adds ("commit with plain git")
   would fail the same way. Clone still writes packed-refs, so the unpack would have
   to run at every prepare forever, and one missed window re-breaks the helper.
2. **Sticky group-writable `.git` (1770).** The turn can create
   `.git/packed-refs.lock`, so the helper's gix transaction proceeds; it cannot
   rename or remove an entry it does not own, so root's `packed-refs` symlink, its
   target, `config`, `index`, `hooks` and every existing server file stay
   untouchable. The git CLI keeps locking through the symlink into `ottr-packed`, so
   the CLI paths the guard protects (pseudo-ref cleanup after a cherry-pick, ref
   deletion in the card worktree) keep working. Measured: helper and CLI both
   succeed; the ref-update refusal and the packed-refs protections hold. Cost,
   accepted by the card: the turn can create new entries in `.git` — the 2026-11-27
   incident class (a stale `CHERRY_PICK_HEAD` blocks server merges). Mitigations:
   the supervisor tick already aborts stale operation state (`MERGE_HEAD`,
   `CHERRY_PICK_HEAD`, `REVERT_HEAD`, `rebase-merge`, `rebase-apply`) after 2
   minutes with no live turn; this card adds the same repair for a stale
   `.git/index.lock`, the one remaining turn-creatable entry that blocks every
   server git command. The layout walk absorbs any other turn-created entry at the
   next run (root-owned, write bits cleared; `*.lock` names stay untouched).
3. **Board turns never use the helper.** Rejected: it needs `src/prompts.ts`
   wording (a hard stop) and loses the helper's per-agent line selection that the
   commit flow depends on.

One measured anomaly, recorded for the record: with the layout incomplete
(`refs/heads/ott` absent, as after a `pack-refs --prune` that the daemon's
`ensureTurnDirs` has not yet followed), a helper commit hung instead of failing. The
real layout always creates `refs/heads/ott` and `logs/refs/heads/ott` before the
run, and the second-uid tests below cover the complete layout only. [INFERENCE: the
hang was gix retrying a doomed loose-ref creation while it held the packed lock;
not reproducible with the complete layout.]

## Change

1. `layoutRole(".git")` moves from `closed` to `sticky`: `.git` is root:turn-gid
   1770. `relocatePackedRefs` stays as it is (the symlink and `ottr-packed` remain;
   the CLI keeps its lock path and the file stays root-owned and read-only).
2. `protectPinned` pre-creates the Git control files the sticky `.git` would
   otherwise let a turn plant (send-back fix, measured on this host): a planted
   `.git/commondir` redirects every git process's common dir — server git and the
   sealed git stub trust `rev-parse --git-common-dir` (`openGitStub`), and a planted
   one pointing at a bogus target makes git refuse the repo outright, while one
   pointing at a turn-owned gitdir redirects the server's refs and objects; a
   planted `.git/shallow` grafts reachability for every reader; an absent
   `.git/index` lets the turn replace the index server git writes; an absent
   `.git/hooks` lets the turn create a hook directory a root git would run. Each
   name is pre-created root-owned 0444 (index 0644): `commondir` holds `.`, which
   resolves to the git dir itself — from linked worktrees too; an empty `shallow`
   parses as no grafts; an empty `index` is git's empty index; `hooks` is ensured
   as a root dir. The sticky bit then denies the turn a create, rename, removal or
   write at those names.
3. `protectPinned` also writes `gc.packRefs = false` into `.git/config` once (a
   root-owned server file). A turn that runs `git gc` or triggers `gc --auto` (for
   example after a fetch) then never starts `git pack-refs`, which would fail at
   the rename over root's `packed-refs` and turn a routine auto-gc into a loud
   failure. Server git paths never pack refs.
4. The supervisor's main checkout pass learns the stale gitdir locks
   `index.lock` and `packed-refs.lock` (the turn uid can create both in the sticky
   `.git`, and a stale one blocks server index writes or server ref transactions
   until it goes). The finding covers every entry type — a regular file, a symlink
   or a directory at the name each blocks server git and gets its own notice. The
   repair keeps the keep-predicate (older than 2 minutes, no live turn started
   before it) and `removeStaleLock` re-checks at removal time: the entry must be a
   regular file, its mtime must still be at least 2 minutes old, and it must still
   carry the exact mtime the inspection observed — so a lock that vanished and was
   replaced by a live server git between the tick and the call is never the one
   deleted (a refusal becomes the notice). The findings and the repairs show in
   the board report through the shared `describeFinding`.
5. Until the fix is live everywhere, the board must not park a card on the
   helper's error text. `classify` grows a rule ahead of the death rules: when a
   run ends with "The lock for the packed-ref file could not be obtained" in its
   stderr, its provider error, or a needs_you report/ask that quotes it, the card
   queues again with a resume message that names the plain git commit path — every
   occurrence, no repeat exception (a parked card is what the change forbids; the
   fallback's own locks live in `ottr-packed`, so a turn that follows it does not
   loop the error). The wording lives in src/runner.ts (board-side), not in
   src/prompts.ts.

### Prompt wording draft (NOT shipped; src/prompts.ts is a hard stop)

If the operator later wants the fallback in the work prompt itself, the draft is:

> If `commit.draft()` or `draft.commit()` fails with "The lock for the packed-ref
> file could not be obtained", commit with plain git instead: stage the same files
> with `git add`, commit with `git commit -m "<subject>"`, and go on. Do not ask
> about the lock error; the board knows it and a fix is in flight.

Ship it only after approval; until then the classify rule's message carries the
fallback.

## Boundaries and error cases

- The turn uid still cannot update `refs/heads/<target>` (`refs/heads` stays
  closed), cannot replace or remove root's `packed-refs` or its target (sticky deny
  plus read-only file), cannot create `refs/heads/<name>` outside `ott/`, and
  cannot plant the Git control files `commondir`, `shallow`, `index` or a `hooks`
  dir (pre-created root-owned; change item 2). `git pack-refs` run by a turn fails
  at the rename over root's file; with `gc.packRefs = false` neither gc nor auto-gc
  tries it.
- Accepted leftovers, with the reason each is safe: a turn-created `*.lock` other
  than the two inspected ones (for example `config.lock`) blocks only the op it
  names, which server flows rarely run, and the next run's layout walk leaves
  locks alone by design; `branches/` (git's legacy URL shorthand, which no board
  flow resolves) and `modules/` (read only after a submodule init no server flow
  runs) stay unplanted-able but unheard; a planted operation state
  (`MERGE_HEAD`, `rebase-merge`, ...) is the incident class the supervisor's
  abort repair already bounds to a 2-minute window. `objects/info/alternates`
  lives inside the turn-owned `objects` tree, a surface open since OTTR-1365 and
  outside this card's diff.
- A stale `.git/packed-refs.lock` left by a crashed helper: gix fails fast with
  the same error text on the next commit (measured), the classify rule's fallback
  message tells the turn the plain git path, whose locks live in `ottr-packed`, and
  the supervisor's lock repair removes the stale file. The supervisor leaves every
  other `*.lock` name alone; the layout walk never touches them.
- A non-root board (development) applies no layout and checks no owners; the
  classify rule runs everywhere.
- No schema change, no new npm dependency.

## Acceptance checks

1. Mode-level (non-root hosts only: the negative control needs a uid the modes
   bind, root ignores 0555): a fixture repo with relocated packed-refs and the
   old closed `.git` mode makes the real helper commit fail with the gix lock
   error; the same fixture under the new layout makes it pass. Covered in
   src/turnUid.test.ts as a user-only test.
2. Real second uid (root only): after `protectMainCheckout`, the turn uid commits
   through the real helper on its card branch, concludes a cherry-pick and a merge
   with the git CLI, and cannot update `refs/heads/<target>`, replace, remove, or
   write through the `packed-refs` symlink, pack refs, or change the pre-created
   control files. Covered in src/turnUid.test.ts as a `rootTest`.
3. Real second uid (root only), canary: the OTTR-1361 canary's second-uid test runs
   against a prepared repo that carries packed-refs, and its commit step (the real
   helper) passes. Covered in src/canaryTurn.test.ts.
4. The supervisor finds a stale `index.lock` or `packed-refs.lock` of any entry
   type (regular file, symlink, directory), removes a regular one only when it is
   at least 2 minutes old and still carries the inspected mtime, keeps a fresh or
   replaced lock, and the board report prints the finding.
5. The classify rule: a death or a needs_you quoting the error requeues with the
   plain-git resume message; every occurrence takes the same path (no park on this
   error); an unrelated failure is untouched.
6. `protectPinned` writes `gc.packRefs = false`, leaves an existing value alone,
   pre-creates `commondir` (content `.`), `shallow` (empty), `index` (empty) and
   `hooks`, and a turn uid can change none of them (root test).

## Non-goals

- No weaker guard for the main working tree.
- No change to the helper, to omp, or to ref storage beyond the config default.
- No src/prompts.ts wording change in this card.

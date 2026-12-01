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

**Premises of the failed attempts, and the final decision.** Round 1 made `.git`
sticky; round 2 enumerated and pre-created the Git control files the sticky dir
allowed; round 3 closed `.git` again and left `.git/packed-refs` as a dangling
symlink — its premise was *a missing target cannot be written*, and the root
merge-check run disproved it: `O_CREAT` follows the symlink and creates the
target in the sticky dir, which made the exact named acceptance test fail
(`echo x > packed-refs` exited 0), and the created file is one git reads as
packed refs. The common root of all three: **any name under `.git`'s subtree
that a turn can create or write is eventually read by git or gix**. The final
design removes that class by permission, not by enumeration:

1. `.git` stays **closed** (root:turn-gid 0750). The turn uid can create no new
   entry in it at all — `commondir`, `shallow`, `index`, `hooks` and any future
   Git control file are impossible, not denied. `layoutRole(".git")` is
   `closed`; the send-back-1 pre-creation is deleted.
2. `unpackPackedRefs` unpacks the packed refs into loose refs (loose-first,
   existing loose refs win) and leaves `.git/packed-refs` as a symlink chain:
   `.git/packed-refs` → `ottr-packed/packed-refs` → `ro/packed-refs`, where
   `ottr-packed/ro` is a root-owned **0755** directory and the final
   `packed-refs` does not exist. With no reachable packed-refs file, gix's
   `is_file()` checks fail and its transaction skips the packed block
   (prepare.rs:255-257): the commit helper needs no write in the closed `.git`
   (measured). Git reads the same ENOENT gracefully and takes no packed lock in
   a fully unpacked repo (measured: cherry-pick silent and clean); the chain's
   existence by lstat also keeps git's create-packed-refs-on-missing-file path
   quiet, whose literal `.git/packed-refs.lock` create died on EACCES when the
   file was simply absent (measured). `ro` is world-readable and traversable
   but only root-writable (0755): a non-ENOENT failure at the chain end would
   be fatal for every turn git command, so the turn must read the ENOENT while
   being unable to create the file.
3. The turn can write nothing git or gix reads: a write through
   `.git/packed-refs` resolves into `ro` (EACCES for the turn, measured via the
   write-bit-off mode simulation and asserted for the real second uid); the
   middle name is root's symlink in the sticky `ottr-packed` dir (EEXIST);
   removal and rename are sticky-denied. A root `git pack-refs` can still
   recreate a real packed file through the chain; `gc.packRefs = false`
   (written by `protectPinned`) keeps routine auto-gc from trying, the next
   `unpackPackedRefs` unpacks and removes it, and the `packed` supervisor
   finding names it meanwhile.
4. The supervisor's stale-lock removal never unlinks the shared name
   (send-back 2, unchanged): quarantine-then-verify-then-delete, findings for
   `index.lock` and `packed-refs.lock` of every entry type.
5. The classify rule from send-back 1 is unchanged: every occurrence of the
   helper's packed-refs lock error queues again with the plain-git resume
   message; the board never parks a card on this error.

Regression tests (each shown red against the code it pins, or runnable only
where its precondition holds): the root second-uid test now asserts the exact
case the root merge-check run failed — `echo x > packed-refs` as the turn uid
exits non-zero and creates nothing — plus middle-name write, middle removal,
`ro` write, control files, and the root-pack self-heal; the mode-level twin
asserts the same write denial with the `ro` write bit dropped (red under the
dangling design, where the write succeeded), the silent CLI cherry-pick, and
the helper's continued commits; `layoutRole` and the prepare-mode assertions
pin `.git` closed. From send-back 2, the swap-at-the-unlink test interposes a
fresh lock at the shared name inside `unlinkSync` and fails against the
check-then-unlink body (the live lock was deleted) while passing against the
quarantine.

### Prompt wording draft (NOT shipped; src/prompts.ts is a hard stop)

If the operator later wants the fallback in the work prompt itself, the draft is:

> If `commit.draft()` or `draft.commit()` fails with "The lock for the packed-ref
> file could not be obtained", commit with plain git instead: stage the same files
> with `git add`, commit with `git commit -m "<subject>"`, and go on. Do not ask
> about the lock error; the board knows it and a fix is in flight.

Ship it only after approval; until then the classify rule's message carries the
fallback.

## Boundaries and error cases

- The turn uid cannot update `refs/heads/<target>` (`refs/heads` stays closed),
  cannot create any entry in the closed `.git` (the control-file class is closed
  by permission), and cannot replace, remove or write through the packed-refs
  chain: a write through `.git/packed-refs` resolves into the root-only `ro`
  dir (EACCES), the middle name is root's symlink in the sticky dir (EEXIST),
  and removal and rename are sticky-denied. Server tags unpack to loose refs in
  the closed server `refs` dir and stay undeletable for the turn. A root
  `git pack-refs` can recreate a real packed file through the chain; the next
  run unpacks and removes it, the supervisor's `packed` finding names it
  meanwhile, and `gc.packRefs = false` keeps routine auto-gc from trying.
- A stale gitdir lock (`index.lock`, `packed-refs.lock` — a killed git can
  leave either behind): the supervisor names it whatever it is and removes only
  the quarantined, verified-stale inode; a live server git's lock is younger
  than 2 minutes and is moved back. Any other `*.lock` name stays untouched by
  the walk and the drift check.
- A non-root board (development) applies no layout and checks no owners; the
  classify rule runs everywhere.
- A concurrent server ref transaction that renames its lock onto a chain
  position while the daemon unpacks recreates the file; the next run unpacks it
  again (self-healing, named by the supervisor meanwhile).
- No schema change, no new npm dependency.

## Acceptance checks

1. Mode-level (non-root hosts only: the negative control needs a uid the modes
   bind, root ignores 0555): a fixture repo with a packed-refs file and the
   closed `.git` mode makes the real helper commit fail with the gix lock
   error; the same fixture with the refs unpacked into the chain makes it pass,
   the CLI cherry-pick concludes silently, the turn cannot create a single new
   entry in the closed `.git` (`ATTACK`, `commondir`, `shallow`), and with the
   `ro` write bit dropped the write through `.git/packed-refs` fails while the
   helper keeps committing and git reads stay ENOENT. Covered in
   src/turnUid.test.ts as a user-only test.
2. Real second uid (root only): after `protectMainCheckout`, `.git` is closed
   0750, the turn uid commits through the real helper on its card branch,
   concludes a cherry-pick and a merge with the git CLI, and cannot update
   `refs/heads/<target>`, create any entry in `.git`, write through the
   `packed-refs` chain, write or remove the middle chain name, or delete a
   server tag. A root-caused packed file self-heals at the next prepared run.
   This is the test the root merge-check run of send-back 2 failed; the write
   through the chain is asserted to exit non-zero and create nothing. Covered
   in src/turnUid.test.ts as a `rootTest`.
3. Real second uid (root only), canary: the OTTR-1361 canary's second-uid test
   runs against a prepared repo that carries packed-refs, and its commit step
   (the real helper) passes. Covered in src/canaryTurn.test.ts.
4. The supervisor finds a stale `index.lock` or `packed-refs.lock` of any entry
   type (regular file, symlink, directory). The removal quarantines the entry
   atomically and deletes only the verified-stale inode: a fresh or replaced
   lock at the shared name survives a swap interposed inside the unlink (the
   regression test plants one), and refusals move the original back. The board
   report prints the findings.
5. The classify rule: a death or a needs_you quoting the error requeues with the
   plain-git resume message; every occurrence takes the same path (no park on this
   error); an unrelated failure is untouched.
6. `protectPinned` writes `gc.packRefs = false`, leaves an existing value alone,
   unpacks a returning packed file, and leaves the chain ending at
   `ro/packed-refs` (absent). The supervisor names a packed file that exists
   between runs.

## Non-goals

- No weaker guard for the main working tree.
- No change to the helper, to omp, or to ref storage beyond the config default.
- No src/prompts.ts wording change in this card.

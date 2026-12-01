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

**Premise of the two failed attempts, and the decision (send-back 2).** The first
fix made `.git` sticky group-writable so the helper could create its lock there;
the second enumerated the Git control files the sticky dir then allowed and
pre-created them. Both share one premise — *the dangerous names can be enumerated
and denied by name while the directory stays writable* — and the premise is wrong:
git (and gix) honor a version-dependent set of gitdir files, so an enumeration is
never complete, and check-then-act on a shared lock name always leaves a window.
The new design drops the premise and closes the class by permission instead:

1. `.git` returns to **closed** (root:turn-gid 0750, as OTTR-1365 shipped). The
   turn uid can create no new entry in it at all — `commondir`, `shallow`,
   `index`, `hooks` and any future Git control file are impossible, not denied.
   `layoutRole(".git")` is `closed` again; the send-back-1 `ensureControlFiles`
   pre-creation is deleted.
2. `relocatePackedRefs` becomes `unpackPackedRefs`: the packed refs are unpacked
   into loose refs (loose-first, existing loose refs win), the packed file is
   removed, and `.git/packed-refs` stays as a **dangling** symlink to
   `ottr-packed/packed-refs`. With no packed-refs file behind the link, gix's
   `is_file()` checks fail and its ref transaction skips the packed block
   entirely (prepare.rs:255-257): the commit helper needs no write in the closed
   `.git` at all — measured (helper commits pass with `.git` at 0555). The git
   CLI still takes a packed lock for every ref transaction, and its lockfile
   resolves symlinks — a dangling final link included, measured — so the CLI's
   lock lands in the sticky `ottr-packed` dir and every CLI path the guard
   protects keeps working (measured: cherry-pick concludes, no
   `.git/packed-refs.lock` appears).
3. A turn's own `git pack-refs` can recreate the target file (its lock lands in
   the sticky dir and renames onto the free name), which re-breaks the helper
   until the next prepared run; `gc.packRefs = false` in `.git/config` (written
   by `protectPinned`, unchanged) stops the accidental triggers, the next
   `unpackPackedRefs` self-heals, and the supervisor names the file until then:
   the new `packed` finding fires while `ottr-packed/packed-refs` exists.
4. The supervisor's stale-lock repair never unlinks the shared name (send-back
   2): `removeStaleLock` moves the entry atomically (`rename`) into a root-only
   quarantine dir inside the git dir, runs the regular-file / 2-minute /
   inspected-mtime checks against the quarantined inode, and unlinks only that
   private path. A lock a live server git creates at the shared name before or
   after the move sits on a different path and is never touched; a refusal moves
   the original back when the name is still free, else leaves it in the
   quarantine and names its path. The findings cover `index.lock` and
   `packed-refs.lock` of every entry type, as before.
5. The classify rule from send-back 1 is unchanged: every occurrence of the
   helper's packed-refs lock error queues again with the plain-git resume
   message; the board never parks a card on this error.

Regression tests added, each shown failing before its fix: the mode-level helper
test now pins the closed dir (a turn cannot create `ATTACK`, `commondir` or
`shallow` in it) and fails under the sticky role tables; `layoutRole` and the
prepareRunWorkspace mode assertions pin `.git` closed (the sticky patch turns
them red); the swap-at-the-unlink test interposes a fresh lock at the shared
name inside `unlinkSync` and fails against the check-then-unlink body (the live
lock was deleted) while passing against the quarantine.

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
  by permission), and cannot replace, remove or write through the `packed-refs`
  symlink. Server tags unpack to loose refs in the closed server `refs` dir and
  stay undeletable for the turn. A turn's own `git pack-refs` can recreate
  `ottr-packed/packed-refs` (rename onto the free name in the sticky dir); the
  next run unpacks and removes it, the supervisor's `packed` finding names it
  meanwhile, and `gc.packRefs = false` keeps routine auto-gc from trying.
- A stale gitdir lock (`index.lock`, `packed-refs.lock` — the turn can plant the
  latter in the sticky `ottr-packed` dir, and a killed git leaves either behind):
  the supervisor names it whatever it is and removes only the quarantined,
  verified-stale inode; a live server git's lock is younger than 2 minutes and is
  moved back. Any other `*.lock` name stays untouched by the walk and the drift
  check.
- A non-root board (development) applies no layout and checks no owners; the
  classify rule runs everywhere.
- A concurrent server ref transaction that renames its lock onto
  `ottr-packed/packed-refs` while the daemon unpacks recreates the file; the next
  run unpacks it again (self-healing, named by the supervisor meanwhile).
- No schema change, no new npm dependency.

## Acceptance checks

1. Mode-level (non-root hosts only: the negative control needs a uid the modes
   bind, root ignores 0555): a fixture repo with a packed-refs file and the
   closed `.git` mode makes the real helper commit fail with the gix lock error;
   the same fixture with the refs unpacked and the link dangling makes it pass,
   the CLI cherry-pick concludes, and the turn cannot create a single new entry
   in the closed `.git` (`ATTACK`, `commondir`, `shallow`). Covered in
   src/turnUid.test.ts as a user-only test.
2. Real second uid (root only): after `protectMainCheckout`, `.git` is closed
   0750, the turn uid commits through the real helper on its card branch,
   concludes a cherry-pick and a merge with the git CLI, and cannot update
   `refs/heads/<target>`, create any entry in `.git`, replace, remove, or write
   through the `packed-refs` symlink, or delete a server tag. A turn-created
   packed file self-heals at the next prepared run. Covered in
   src/turnUid.test.ts as a `rootTest`.
3. Real second uid (root only), canary: the OTTR-1361 canary's second-uid test runs
   against a prepared repo that carries packed-refs, and its commit step (the real
   helper) passes. Covered in src/canaryTurn.test.ts.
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
   unpacks a returning packed file, and leaves the dangling link. The supervisor
   names a packed file that exists between runs.

## Non-goals

- No weaker guard for the main working tree.
- No change to the helper, to omp, or to ref storage beyond the config default.
- No src/prompts.ts wording change in this card.

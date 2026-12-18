# The packed-refs lock vs the commit helper (OTTR-1400)

A work turn can commit with the commit helper (`commit.draft()` then `draft.commit()`)
in every project after the main checkout guard prepared the project (OTTR-1365). No
turn parks because of the guard layout. Status: implemented here.

## OTTR-1465: the premise that failed (2026-12-18)

AGEN-254 failed twice with the packed-ref lock error in a project whose layout
carried no packed-refs file at all, so this card revisited the premise below.
The premise was incomplete: gix-ref 0.65.0 opens the packed block when the
store's packed-refs mode takes updates *or* when either name exists as a file
(`prepare.rs`: `maybe_updates_for_packed_refs.is_some() ||
packed_refs_path().is_file() || packed_refs_lock_path().is_file()`), and a
commit (a `Target::Object` ref update) then always lands in the packed
transaction. The fault on the live board was a stale `.git/packed-refs.lock`:
a helper killed mid-commit leaves its own, a root git can write one into the
closed `.git`, and the acquire then fails with EEXIST — the same "The lock
for the packed-ref file could not be obtained" text, on every later commit,
with no packed-refs file anywhere.

Measured on this host, omp 19.1.1 (the image pin), 2026-12-18:

- A closed-`.git` fixture with both names absent: the helper commits.
- The same fixture with a 10-minute-old `.git/packed-refs.lock` and no
  packed-refs file: the helper fails with the packed-ref lock error, twice in
  a row; the lock survives.
- No routine git operation creates either name (fetch, fetch --prune, push,
  reset, gc --auto, maintenance run --auto, repack, cherry-pick and its
  abort, worktree add, remove and prune, status all leave both names
  absent); an explicit `git pack-refs` and a clone create the packed-refs
  file.

So the guard keeps both names absent, not one. The change (the smallest of
the card's options):

1. `unpackPackedRefs` removes a `.git/packed-refs.lock` that is a regular
   file older than 2 minutes (`STALE_LOCK_MIN_AGE_MS`); a younger lock may
   belong to a live transaction and stays; a symlink or another non-regular
   entry stays and is the supervisor's finding.
2. The supervisor inspects and quarantines `packed-refs.lock` like
   `index.lock` (`LOCK_FILES`, `removeStaleLock`): the same keep-predicate,
   the same quarantine-then-delete, the same refusal notices. A stale lock
   is gone within one tick, so a running turn's next helper commit works
   without waiting for the next run.
3. The classify rule (src/runner.ts) stays: a mid-run root `git pack-refs`
   can still create the packed-refs file between a run's prepare and its
   commit step; that run requeues with the plain-git message and the next
   prepare unpacks the file.

The other two options of the card, rejected:

1. A packed-refs lock path the turn uid can write (through the store layout,
   for example a worktree `commondir` redirect). Rejected: gix resolves the
   lock at `<common dir>/packed-refs.lock`, and git's CLI shares that path,
   so any redirect that lets the helper take the lock also lets the turn
   delete refs (its own loose refs first) — the direction forbids a change
   to who can delete refs — and it opens a turn-writable directory inside
   `.git`, the control-file class the closed `.git` exists to close.
2. The helper commits through the git CLI when the gix ref transaction
   cannot take its lock. Rejected: the helper's ref write is native code in
   the omp binary (pi-natives), which ottr does not ship or patch; the
   worker image pins omp and ottr has no seam in that path.

Acceptance: the mode-level twin and the root test plant the stale lock and
require the failure, the heal, the commit and the refused ref deletion
(src/turnUid.test.ts, `expectStalePackedLockCore`); the canary turn after
the image roll runs the helper commit once
([post-roll-canary.md](post-roll-canary.md)).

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

**The premises that failed, and the operator's direction.** Round 1 made `.git`
sticky; round 2 enumerated and pre-created the control files that allowed; round
3 closed `.git` again but left `.git/packed-refs` as a dangling symlink, whose
premise was "a missing target cannot be written" (the root merge-check run
disproved it: `O_CREAT` follows the symlink and creates the target); round 3's
chain ended at a name inside a root-only-write dir, whose premise was "the
turn cannot create the chain's end" — disproved on this host by the root
daemon itself: the unpacker validated packed ref names only loosely, and
`writeLooseRef` walks the ref's segments with `pinChild` (openat accepts `..`),
so a turn-planted packed-refs line `<sha> refs/../shallow` made the daemon
create root-owned `.git/shallow` and `refs/../../proof.txt` made it create an
attacker-named file in the protected project dir — the exact Git-control-file
class the guard closes. The common root of every round: **any
turn-writable-or-turn-planted name under `.git`'s subtree is eventually read
or written by git, gix, or the daemon**. The operator's direction removes the
class by construction:

1. **No packed-refs file and no packed-refs symlink at all.**
   `unpackPackedRefs` unpacks every packed ref into a loose ref (loose-first,
   existing loose refs win), removes `.git/packed-refs` in any form (real
   file, legacy symlink with its target file), removes the whole
   `.git/ottr-packed` dir, and creates nothing.
2. `.git` stays **closed** (root:turn-gid 0750): a turn can create no new git
   control file there — commondir, shallow, index, hooks, any future name.
3. With no packed-refs file and no `.git/packed-refs.lock`, gix-ref 0.65.0
   opens no packed transaction for a commit (prepare.rs:255-257) and the
   commit helper needs no lock in `.git` (measured).
4. `protectPinned` keeps the file away: it writes `gc.packRefs = false` and
   `maintenance.pack-refs.enabled = false` and
   `maintenance.pack-refs.auto = false` into `.git/config`, so neither gc nor
   `git maintenance` packs refs; the supervisor's `packed` finding names
   `.git/packed-refs` if it comes back, and the daemon unpacks and removes it
   again at the next run.
5. Every packed ref name is validated before anything is written: a segment
   that is empty, `.`, `..`, `@`, ends in `.lock`, or contains a backslash
   fails the run with nothing written (the send-back's `refs/../shallow`
   escape is refused).
6. The supervisor's stale-lock removal quarantines before deleting
   (send-back 2, unchanged), scoped to `index.lock` — the only gitdir lock a
   stale copy of which can block server git in this layout.
7. The classify rule from send-back 1 is unchanged: every occurrence of the
   helper's packed-refs lock error queues again with the plain-git resume
   message; the board never parks a card on this error.

## The server paths that write packed-refs, covered

- **clone** writes a packed-refs file (measured): a project added to the board
  carries it until its first prepared run, which unpacks and removes it; the
  supervisor names it in the window.
- **fetch with pruning** deletes refs; in the unpacked repo a deletion takes
  the packed lock and — with the closed `.git` — fails loudly for the turn
  (measured: `fetch --prune` with a needed prune exits non-zero and names
  `packed-refs.lock`). Plain fetch, push, commit, cherry-pick, merge and
  stash work (measured). Server-side fetches and deletions run as root and
  are unaffected. Documented as the direction's one turn flow cost.
- **worktree add** writes no packed-refs (measured).
- **gc** packs refs only when `gc.packRefs` is true; the daemon's config
  default disables it (measured: `git gc` leaves no packed-refs and exits 0).

**Send-back 2 (this round).** The root merge-check runner reproduced two more
escapes in the migration itself. First: the round-4 code read the legacy
packed file and unlinked it through the plain path
`.git/ottr-packed/packed-refs`, so a symlink planted at `ottr-packed` made the
daemon read an attacker-chosen packed file into the project's loose refs and
delete that file outside the project (measured: `outside packed-refs survives:
false`, and attacker-chosen ref values landed as loose refs). The fix closes it
by the rule the whole guard now follows — **the migration never re-resolves a
path below the git dir**: the legacy dir is pinned with `pinChildIfPresent`
(O_NOFOLLOW, refusing a symlink or any non-dir at the name with the base
commit's error), the legacy packed file is read and unlinked through the
pinned fd, the dir's remaining children (a turn could have planted junk
symlinks in the old sticky layout) are each anchored by their own O_NOFOLLOW
open (a symlink child is unlinked as a link, never followed), and the emptied
dir is removed by its real path only after an inode identity check against the
pinned fd (rmdir does not traverse the proc magic link; a swap fails the run).
A turn-side plant of the symlink cannot exist in the shipped closed `.git`;
the guard refuses it regardless.

**Send-back 1 of this round (the migration post-condition).** The first v7
implementation removed the legacy target file and the dir but never unlinked
the validated legacy symlink at `.git/packed-refs` — it dangled, and the
supervisor's `packed` finding kept reporting after preparation, because
`existsSync` returns false for a dangling symlink and the test missed it. The
shared premise of the earlier fixes — *each blocker names a design defect, so
each fix reshapes the design* — is wrong for this round: blocker 8 was a
missed line in a correct design and blocker 6's quoted probe no longer exists
on the branch. The replaced approach: the migration has an exhaustive
post-condition — after `unpackPackedRefs`, an lstat of every packed-refs
related name (`packed-refs`, `packed-refs.lock`, `ottr-packed`) throws —
asserted at lstat level in the tests, never with `existsSync`.

**Send-back 3 (blocker 6's evidence, and the drift that produced it).** The
root test's probe list was found to still contain the round-3 write-through
case and the chain-era invariants — a partial patch left a stale duplicate of
the whole root-test body next to the current one, so the root host ran
assertions from a design two rounds gone while this host ran the current
twin. The premise of the per-round fixes (*the quoted case is stale and the
merge check will run the current tree*) cannot be executed on a non-root
host, so the class is closed by construction instead: the root test and the
mode-level twin now share one assertion core — the packed-refs absences (at
lstat level), the closed-dir write refusals (including the exact
`echo x > packed-refs` probe the checker quoted, asserted to fail and create
nothing), and the update flows — extracted into helpers both tests call. The
mode-level twin runs on this host in every gate run, so any future drift
between the two bodies fails here first; the root test's name carries
`[requires uid 0]` so a skip states its reason. The quoted case does not
exist at HEAD (grep count 0 for the write-through probe list).

**Send-back 2 (fuzz-found primitive defects).** The checker's probes found
three defects that reading could not enumerate — the shared premise of the
earlier fixes (*each escape is a distinct site to patch*) was wrong; the
replaced approach makes the migration's primitives fail-safe by construction:

- **Descriptor leak** (a 1200-tag pack hit EMFILE under the 1024 limit and
  aborted preparation): `writeLooseRef` reattached its fd without closing the
  parent on the mkdir branch, leaking one descriptor per nested level. Fixed:
  the parent is closed before reattaching. Regression test: a 200-level ref
  chain must leave the process's open-descriptor count within 5 of its
  baseline (red before the fix: ~200 leaked).
- **Blocking special file** (a real second uid planted a FIFO in the legacy
  root:turn-gid dir and froze the worker): the child sweep opened entries with
  plain `O_RDONLY` before checking their type. Fixed: the sweep `lstat`s first
  and never opens a special file — symlinks, FIFOs, sockets and devices are
  unlinked without being opened. Regression test: a planted FIFO must be
  removed without blocking (red before: the test froze).
- **Lock-restoration overwrite** (a live lock acquired during the refusal was
  replaced by the original): the refusal restored by check-then-rename. Fixed:
  the restoration `link`s the quarantined inode onto the name atomically
  (EEXIST keeps the original in the quarantine and names it; a directory in
  the quarantine is kept the same way — EPERM) and only then unlinks the
  quarantine copy, so no racing acquisition can ever be overwritten.
  Regression test: the restoration must never probe the shared name (the old
  code's `lstat` probe was the check-then-act window; red before, green
  after). Second: blocker 6's quoted probe belongs to
the round-3 tree and no longer exists on this branch — the root test's write
cases were removed with the symlink itself, replaced by closed-dir EACCES
refusals that are uid-independent; the root test's assertions were re-audited
for the root host (every must-fail case is a structural closed-dir denial, and
the helper's gix skip is file-absence-based, verified at mode level with the
same 0555 denials).

## Flow costs of the direction (accepted, documented)

- Ref deletions from a card worktree (`git branch -d`, `git tag -d`,
  `fetch --prune` with a needed prune) fail loudly with git's own error
  naming `packed-refs.lock`. Ref updates and the helper are unaffected;
  the board's branch/tag deletions run server-side as root.
- A CLI cherry-pick concludes, but its sequencer state cleanup
  (`CHERRY_PICK_HEAD`, `AUTO_MERGE`) goes through the same packed lock and
  fails, leaving those files in the turn-owned worktree gitdir; the turn
  removes them with plain `rm` and the next operation proceeds (covered in
  the tests).

## Regression tests (send-back 4 numbering)

- **Blocker 1 (`..`-escape / control files):** a planted packed-refs with
  `refs/../shallow`, `refs/../../proof.txt`, a `.lock`-ending and a `.`-
  segment line makes `unpackPackedRefs` throw with nothing written outside
  the packed file (red against the round-3 code, which created the files);
  the root second-uid test asserts `.git/packed-refs` and `.git/ottr-packed`
  do not exist after the prepare and that the turn's writes at both names
  are refused — red against every symlink design, where both existed.
- **Blocker 6 (acceptance-unmet-root-test):** the root test's write case is
  gone with the symlink; in its place the root test asserts the turn's
  writes at `.git/packed-refs` and `.git/packed-refs.lock` exit non-zero and
  create nothing (a dangling symlink made that exact probe exit 0 — red
  against round 3), and the mode-level twin runs the same probe on every
  host with omp (red against round 3, verified by the round-3 mutation run).
  The root test additionally covers the root-pack self-heal, the helper
  commits, the silent cherry-pick with its removable state files, and the
  server-tag refusal.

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
  cannot create any entry in the closed `.git` (the control-file class is
  closed by permission, and there is no packed-refs file or symlink to write
  through), and cannot delete server refs (tags unpack to loose refs in the
  closed server `refs` dir) or its own branches/tags from the worktree (a
  deletion takes the packed lock; see the flow costs above). A root
  `git pack-refs` recreates the packed file; the next run unpacks and removes
  it, the supervisor's `packed` finding names it meanwhile, and
  `gc.packRefs = false` keeps routine auto-gc from trying.
- A stale `index.lock` (a killed git leaves it behind): the supervisor names
  it whatever it is and removes only the quarantined, verified-stale inode; a
  live server git's lock is younger than 2 minutes and is moved back. Any
  other `*.lock` name stays untouched by the walk and the drift check.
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
   error; the same fixture with the refs unpacked and the file removed makes
   it pass, the CLI cherry-pick concludes, the turn cannot create a single new
   entry in the closed `.git` (`ATTACK`, `commondir`, `shallow`,
   `packed-refs`, `packed-refs.lock`), a planted packed-refs with `..`-segment
   ref names is refused with nothing written outside it, and the sequencer's
   leftover state files are turn-removable. Covered in src/turnUid.test.ts as
   a user-only test.
2. Real second uid (root only): after `protectMainCheckout`, `.git` is closed
   0750, no packed-refs file and no `ottr-packed` dir exist, the turn uid
   commits through the real helper on its card branch, cherry-picks (with its
   removable state files), and cannot update `refs/heads/<target>`, create any
   entry in `.git`, or delete a server tag. A root-caused packed file
   self-heals at the next prepared run. This is the test the root merge-check
   run of send-back 3 failed; the write cases it failed on no longer exist
   (there is no packed-refs name to write through) and the write-refusal cases
   assert exit non-zero with nothing created. Covered in src/turnUid.test.ts
   as a `rootTest`.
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

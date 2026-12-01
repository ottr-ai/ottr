# Release admin entry seal

## Problem

The release command and the post-release command run git as the server uid
(root on the deployed host) against git admin entries that a same-uid process
of the project can mutate while the commands run:

- The release command runs in the release card's worktree. Its admin entry
  (`<main>/.git/worktrees/<name>`) and the worktree's `.git` link file are
  turn-uid-owned. OTTR-1404 checks the entry before the spawn
  (`adminEntryProblem`), but a concurrent work turn of the same project can
  rewrite `commondir` or swap the entry after the check and while the command
  runs. A decoy bare repository named by a planted `commondir` picks the
  repository's config, hooks and remotes, so the command's `git tag` lands in
  the decoy and its `hooks/reference-transaction` runs (proven in
  OTTR-1404's test suite).
- The post-release command's scratch worktree is server-created, so its admin
  entry starts root-owned — but `.git/worktrees` is a turn part of the
  protected layout (`TURN_PARTS` in `src/turnUid.ts`), and the next worktree
  run's layout walk hands every entry below it to the turn uid
  (`chownTreeFd`). A work turn that starts while the command runs demotes the
  entry and opens the same window.

`GIT_COMMON_DIR` and `GIT_DIR` stay rejected (OTTR-1162): release scripts name
their repos with path arguments, so a forced value would redirect every git
call the command makes.

## Decision

The admin entry of both commands' worktrees is root-owned, in a reserved
namespace, for the whole run. Nothing is chowned back and forth: the seal is
ownership at creation, held by three facts that hold simultaneously for the
whole run.

1. **Reserved namespace.** Both commands create their scratch worktree under
   the server's temp dir with a `mkdtemp` name of `ottr-rel-` plus random
   characters, so the admin entry is `.git/worktrees/ottr-rel-<random>`. The
   release command moves from the card worktree to a server-created scratch
   at the reviewed commit (detached, like the post-release scratch); the
   post-release command renames its `ottr-post-release-<random>/wt` scratch
   into the same namespace.
2. **Layout roles.** In `src/turnUid.ts`, `.git/worktrees` becomes a sticky
   dir (1770, root:gid) and `.git/worktrees/ottr-rel-*/**` becomes a server
   role: root-owned, group and other write stripped. A sticky dir lets the
   turn add an entry and remove one it owns, but not move or remove one it
   does not own — the same mechanism that protects root's `packed-refs`
   (OTTR-1365). The card worktree entries below `.git/worktrees` keep the
   turn role, so a work turn can still create and remove its own worktrees.
   `layoutRole`, `layoutTree`, `layoutOwnerDrift` and `fixLayoutOwners` are
   role-table-driven, so the walk applies, detects and repairs the new roles
   without new repair code. An existing install flips on its next worktree
   run.
2a. **The commands apply the parent layout themselves.** On Linux a rename
   needs only the parent directory's write, so the seal cannot wait for a
   work turn to flip the worktrees dir. When the run carries the project
   identity and runs as root, `runReleaseCommand`, `runPostReleaseCommand`
   and `landPostReleaseCommand` call `protectMainCheckout` on the main
   checkout and then `ensureWorktreesParent`: the layout walk only processes
   directories that exist, and git removes the worktrees dir when its last
   entry goes, so the scratch's own `worktree add` would otherwise recreate
   the parent unprocessed. `ensureWorktreesParent` creates the parent through
   pinned fds and sets the sticky role on it either way, and throws when the
   result is not a sticky root:gid directory. `openSealedScratch` verifies
   that exact state again right before it creates the entry (a scratch is
   never created beside an unprocessed parent), so the seal establishes and
   verifies its own precondition on every release-side path, independent of
   turn scheduling. The callers pass `projectTurnUid(project)` when uid
   isolation is on.
3. **Verify once.** After the server's git creates the scratch, the run
   checks the entry once with the `adminEntryProblem` rules (real directory,
   `commondir` a regular file that resolves to the board's own `.git` on both
   sides by real path, no `config.worktree`) plus `git rev-parse HEAD` equal
   to the requested commit. One check is sound for the whole run because:
   - the entry's contents are root-owned, so the turn uid cannot rewrite
     `commondir`;
   - the worktrees parent is sticky root:gid (decision 2a), and the turn uid
     owns neither the parent nor the entry, so it cannot rename the entry
     away, remove it, or create the name in its place;
   - the layout walk no longer demotes reserved entries to the turn uid, so
     no work turn that starts mid-run is handed the entry;
   - the scratch checkout dir sits in the server's `mkdtemp` dir (mode 700),
     so the worktree's `.git` link file is out of the turn uid's reach, and a
     directory cannot be renamed away without write permission on itself.

The pre-spawn checks of OTTR-1404 stay exactly where they are: the card
worktree must link to the board's gitdir, be clean and be at the reviewed
commit, with `adminEntryProblem` on the card entry — they decide whether the
release may publish and which commit the scratch is created at. The command
then runs in the scratch; `releaseEnv`'s `safe.directory` pins keep their
shape (reset entry first, exactly two paths) and now pin the scratch path and
the main checkout. The preflight `git rev-parse --show-toplevel` runs in the
scratch with the command's exact env.

### Sweep

Each release or post-release run removes every `ottr-rel-*` admin entry of
the project before it creates its scratch (root, anchored `removeBelow` with
the same anchor `guardAdminEntries` uses). The publishing claim is held while
the command runs, so no live scratch of the same project exists and every
reserved entry at sweep time is stale: a crashed run's residue, or a fake
entry a turn planted (the turn can create names in the group-writable parent;
the layout walk strips their write bits, and the sweep removes them). The
sweep never follows an entry's `gitdir` file. A crash's temp checkout dir
(root-owned, in the server temp dir) is not swept: the per-project claim
cannot rule out another project's live scratch in the shared temp dir, and a
root-owned dir there is inert junk the OS temp cleaning removes.

### Crash story

There is no seal-then-restore pair to crash between. A server death
mid-command leaves the root-owned reserved entry and the temp checkout dir.
The card worktree's admin entry is never root-owned at any point. The next
work turn of the project is unaffected: the sticky parent keeps its
create-and-remove rights, the layout walk hands it its own entries, and a
root-owned reserved sibling blocks nothing. The next release or post-release
run sweeps the residue. `git worktree prune` run by a turn against a stale
root-owned entry warns; the crash test records its exit code, and if it is
non-zero, a sweep hook at server boot joins in the same commit.

### What the release command's cwd change means

The command now runs in a detached scratch at the reviewed commit instead of
the card worktree. The tree content, `OTTR_RELEASE_*` facts, env hygiene,
redaction, output streaming and the tag claim check are unchanged. A command
that reads the checked-out branch name at `HEAD` sees `HEAD` (detached), the
same view the post-release command has always given. Commands keep creating
the tag in the board's repository (shared common dir) and pushing it with the
server's credentials.

## Alternatives considered

- **fd-pinned root chown of the card worktree's admin entry, restore in
  `finally`, boot-time repair.** Rejected. It does not close the window: the
  command's cwd is the card worktree, whose `.git` link file stays
  turn-uid-writable — a mid-run rewrite redirects git to a fully
  attacker-controlled admin entry without touching the sealed one, and the
  non-goals forbid chowning the worktree itself. The seal is also a mutation
  that must be undone: a crash between chown and restore leaves the card's
  own admin entry root-owned and the next work turn cannot remove that
  worktree until a repair runs, so the design needs a restore record plus
  boot machinery. And a concurrent work turn's layout walk re-chowns the
  entry to the turn uid mid-run (the `turn` role recurses with
  `chownTreeFd`), reopening the window unless the same layout change is made
  anyway — at which point the chown dance buys nothing and keeps its crash
  surface. The task text's soundness note applies to the path-lookup form;
  the fd-pinned form is sound but still carries the other three defects.
- **Read-only bind mount of the admin entry in a private mount namespace.**
  Rejected. It needs mount privileges at run time (absent in default
  containers; host-dependent), and a crash leaks the mount: a read-only mount
  left over the admin entry bricks the next work turn's git writes until an
  operator unmounts it. The POSIX owner-and-permission seal needs no
  privilege beyond the root the run already has, and leaves no state behind.

## Effect on other paths

- Work turns: unchanged abilities. They create and remove their own worktree
  entries (sticky + group write), their entries keep the turn role, and
  `guardAdminEntries` still removes their symlinked and stale entries. The
  change narrows what a turn can do to entries it does not own; the planted
  content a turn can put where server git reads it shrinks by one class.
- The post-release command keeps its flow; it gains the reserved namespace,
  the verify-once check and the sweep.
- `docs/specs/release-worktree-ownership.md` (OTTR-1404) stays accurate; its
  risk paragraph names this card as the owner of the run-window seal. The
  protected-layout spec (`docs/specs/main-checkout-guard.md`) and
  `docs/WORKERS.md` R5-1 gain the new roles of `.git/worktrees` in the same
  commit that moves them.

## Test plan

1. **Release attack test (root-gated, OTTR-1353 guard).** Real git, real
   second uid. A decoy bare clone with a `hooks/reference-transaction` script
   that touches a marker file. The command script signals readiness, waits
   for a go file, then runs `git rev-parse --show-toplevel` and `git tag`.
   While it waits, a second-uid attacker process plants a decoy `commondir`
   into every admin entry it can write and tries to rename the reserved
   entry. The run publishes, the marker stays absent, and the tag lands in
   the real repository. Fails against the pre-seal base: there the command
   runs in the card worktree, the plant succeeds, and the hook fires.
2. **Post-release attack test (root-gated).** Same decoy; the command writes
   a tracked file, so the board's own `git add` and `git commit` fire the
   decoy's hook when the entry is planted. While the command runs, the test
   applies the real per-turn layout walk (the path a concurrent work turn
   runs), then the second-uid attacker plants and swaps. The marker stays
   absent and the command's commit lands in the real repository. Fails
   against the pre-seal base: the walk hands the root-owned entry to the turn
   uid, the plant succeeds, the hook fires.
3. **Crash test (root-gated).** Create the sealed scratch, then simulate the
   server's death by skipping cleanup. As the second uid, `git worktree add`
   and `git worktree remove` succeed with the residue present, the card
   entry's owner never changed, and `git worktree prune` behavior is
   recorded. The sweep (root) then removes the reserved entry.
4. **Sweep and planted state (every runner).** A run's sweep removes planted
   reserved entries (a fake entry directory and a symlinked entry) and names
   them in the log, keeps card entries, and the reserved namespace can never
   collide with the random `mkdtemp` scratch name. The verify-once green path
   runs in every release and post-release test; a refusal needs a same-uid
   racer mid-creation, which the root-gated attack tests drive for real.
5. **Layout roles (root-gated, next to the existing layout tests).** After a
   worktree run, `.git/worktrees` is 1770 root:gid, reserved entries and
   their contents are root's without group or other write, card entries stay
   the turn uid's, and `layoutOwnerDrift`/`fixLayoutOwners` agree with the
   walk.
6. Existing release and post-release tests keep passing with the scratch cwd;
   pins tests assert the scratch path in `repoPaths`.

The root-gated tests skip with a warning on non-root runners, following the
OTTR-1353 second-uid guard.

## Acceptance checks

- The two attack tests and the crash test exist, are root-gated, and fail on
  the pre-seal base for the attack pair.
- `bun run check` and `bun test --timeout=20000` stay green; no new npm
  dependency; no `safe.directory=*` anywhere.
- No change to the pins shape (empty reset entry first, exactly two paths) or
  to `src/prompts.ts`; no chown of the card worktree; no uid change for the
  command.

## Risks

- A release command that depends on the checked-out branch name behaves
  differently (detached `HEAD`), disclosed above; the post-release command
  set the precedent.
- A turn uid can create fake `ottr-rel-*` entries; they are inert (write bits
  stripped by the walk) and the next release run's sweep removes them. Git
  names an admin entry after the checkout's basename, so a planted
  `ottr-rel-*` name can never collide with the random `mkdtemp` name the
  commands use.
- Linux checks no write permission on the renamed directory itself, only on
  the parent: the pre-flip window is not closed by plain POSIX. The commands
  apply the protected parent layout before they touch the worktrees dir
  (decision 2a), so the window never spans a scratch creation; the attack
  tests assert the parent's sticky root:gid state at the ready mark.
- `git worktree prune` exit behavior on a stale root-owned entry is recorded
  by the crash test (decision point named in the crash story).

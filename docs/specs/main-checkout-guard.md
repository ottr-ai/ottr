# Main checkout guard (OTTR-1365)

Only the board server writes a project's main checkout and its target ref. A supervisor
tick finds a blocked main checkout, repairs the safe cases, and shows a board notice for
the other cases.

Incidents:

- 2026-11-27: a stale `CHERRY_PICK_HEAD` in `/workspace/ottr`, left by a turn uid, made 6
  server pushes fail with "You have not concluded your cherry-pick". The board showed no
  cause.
- Work turns moved the local main three times (OTTR-1185, OTTR-1156, agent-data AGEN-160
  and AGEN-192). The agent-data main was ahead of origin five times. Every agent-data merge
  waited until the operator rebased and pushed by hand.
- Root-owned files in card gitdirs (OTTR-1255 and others: `logs/HEAD`) made commits fail
  until the operator changed the owner.

OTTR-1226 ([work-turn-main-guard.md](work-turn-main-guard.md)) detects and undoes a
main move after a work turn. This spec adds the layer below it: the turn uid cannot move
main at all, and the supervisor repairs the checkout state that blocks merges.

## Writers of a main checkout (census, 2026-11-29)

The table names every code path that writes a main checkout or its shared `.git` dir.
The board server and the worker daemon run as uid 0 in their containers. A turn runs as
`projectTurnUid(project)` (docs/specs/worker-turn-uid-isolation.md) when the daemon or
board is root. The same layout applies to every board project, the data repo
(agent-data) included.

| Writer | Code | Writes | Uid |
|---|---|---|---|
| Worktree create | `createWorktree` (src/worktree.ts) | `.git/worktrees/<id>`, `refs/heads/ott/...`, `.worktrees/<id>` | server (0) |
| Worktree remove, branch delete | `removeWorktree`, supervisor cleanup | `.git/worktrees/<id>`, card ref, `.worktrees/<id>` | server (0) |
| Server merge and push | `serverMergePush` | `refs/heads/<target>`, main working tree, `refs/remotes/origin/<target>` | server (0) |
| Push to origin button | `POST /api/projects/:project/push-main` | `refs/remotes/origin/<target>` | server (0) |
| Automatic rebase on a rejected push | `rebaseTargetBranch` (sealed stub) | `refs/heads/<target>`, main working tree | server (0) |
| Work-turn main guard reset | `resetBranchTo` | `refs/heads/<target>`, main working tree | server (0) |
| Fetches | `fetchOriginBranch`, `fetchPrHead`, `deleteRemoteBranch` | `objects`, `refs/remotes`, PR refs | server (0) |
| Interview plumbing commit (PR mode) | `commitFileOnBranch` | `objects`, a card ref | server (0) |
| Per-run ownership | `prepareRunOwnership`: the `/data/<project>` close (`runDataRoots`), then `prepareRunWorkspace` (worker daemon). The local merge prepare runs both in a child (`prepareLocalRunOwnership`), because the walks stopped the server. An entry with the right owner stays as it is: a new ctime makes git read the file again | owner and mode of `/data/<project>`, the project dir, `.git`, the run's cwd | daemon (0) |
| Work turn, merge turn | the agent's own git in its worktree | `objects`, its card ref, `.git/worktrees/<id>` | turn uid |
| Interview turn, non-PR project | before 2026-11-30 the agent committed `AGENTS.md` on main; now the server lands it (`landFileOnTarget`) | main working tree, `refs/heads/<target>` | server (0) |
| Push-retry rebase turn | before 2026-11-30 the agent rebased the local target in the main checkout; now the agent rebases its card branch in its worktree and the server moves main | `refs/heads/<target>` | server (0) |
| Grill, trending scout, inbox sweep | run in the main checkout, read-only by prompt | nothing by design | turn uid |
| Stray work turn (the incidents) | `git` in the main checkout against the rules | anything | turn uid |

Target: only the server (uid 0) writes the main working tree, `refs/heads/<target>`,
`packed-refs`, `HEAD`, `config`, `index` and the other root files of `.git`.

## Behavior

### 1. Protected layout

The root daemon applies the protected layout in `prepareRunWorkspace` before each turn
spawns. The function `protectMainCheckout(projectDir, ids)` in src/turnUid.ts owns the
layout. The layout:

| Path (relative to the project dir) | Owner | Mode |
|---|---|---|
| project dir | 0, group = turn gid | `0750` |
| main working tree: every entry except `.git` and `.worktrees` | 0 | unchanged, group and other write bits cleared |
| `.worktrees` | 0, group = turn gid | `0750` |
| `.worktrees/<id>` of the run (the run cwd) | turn uid | `0700` (as today) |
| `.git` | 0, group = turn gid | `0750` (closed; OTTR-1400 send-back 2 — the commit helper needs no write here once no packed-refs name exists, and the closed dir makes every planted Git control file impossible) |
| every `.git` entry not named below (`HEAD`, `config`, `index`, `hooks`, `info`, `refs/heads/<target>`, `refs/tags`, `logs/HEAD`, ...) | 0 | group and other write bits cleared |
| `.git/packed-refs` | — | absent (OTTR-1400 send-back 4: the daemon unpacks the packed refs into loose refs and removes the file and the legacy `ottr-packed` dir; with both names absent, gix's packed transaction has no lock to acquire and the commit helper needs no write in the closed `.git` — either name as a file re-opens the transaction, the file fails the lock create and a leftover lock fails the acquire, OTTR-1465; a returning file is a supervisor finding and the next run unpacks it) |
| `.git/packed-refs.lock` | — | absent (the prepare removes a stale lock — a regular file older than 2 minutes, OTTR-1465 — and the supervisor quarantines it like `index.lock`; a live-age lock may belong to a running transaction and stays. Git's prophetic lock create for an update fails with EACCES and is reported without failing the command; a ref *deletion* from a card worktree fails loudly — the direction's one turn flow cost; server deletions run as root) |
| `.git/info/exclude` | turn uid | unchanged (a local-only `AGENTS.md` goes in this file; it only changes what git ignores) |
| `.git/refs`, `.git/logs`, `.git/logs/refs` | 0, group = turn gid | `1770` (sticky: a turn can add a new entry, for example `refs/stash`, but it cannot rename or remove an entry it does not own) |
| `.git/refs/heads`, `.git/logs/refs/heads` | 0, group = turn gid | `0750` |
| `.git/worktrees` | 0, group = turn gid | `1770` (sticky: a turn adds and removes its own card entries, but it cannot rename or remove an entry it does not own) |
| `.git/worktrees/ottr-rel-*` and their contents | 0 | group and other write bits cleared (the release and post-release scratch entries; a turn can neither rewrite their `commondir` nor move them while a release command runs — docs/specs/release-admin-entry-seal.md) |
| `.git/objects`, `.git/worktrees/<card id>`, `.git/lfs`, `.git/rr-cache`, `.git/refs/heads/ott`, `.git/logs/refs/heads/ott`, `.git/refs/remotes`, `.git/logs/refs/remotes` | turn uid (recursive) | as git writes them |

The daemon creates `refs/heads/ott`, `logs/refs/heads/ott`, `refs/remotes` and
`logs/refs/remotes` when they are absent. It unpacks the packed refs into loose
refs and removes `packed-refs` and the legacy `ottr-packed` dir entirely
(`unpackPackedRefs`, OTTR-1400 send-back 4). With no packed-refs file and no
`.git/packed-refs.lock`, the commit helper's gix skips its packed transaction,
git updates take only the loose ref's lock, and git's
create-packed-refs-on-missing-file path reports its EACCES on stderr without
failing the command. Ref deletions from a card worktree take the packed lock
and fail loudly (the direction's one turn flow cost); server-side deletions run
as root. A returning packed-refs file is a supervisor finding and the next run
unpacks it. Entries whose name ends in `.lock` are never chowned or reported by
the walk or the drift check: a lock belongs to a live git.

Consequences for the turn uid:

- `git update-ref refs/heads/<target>`, `git merge` or `git commit` in the main checkout,
  `git cherry-pick` in the main checkout, and `git branch <name>` outside `ott/` fail. Git
  prints the refusal with the path, for example `cannot lock ref 'refs/heads/main':
  Unable to create '.../refs/heads/main.lock': Permission denied`. That is the clear error.
- A commit, merge or cherry-pick in the card worktree works. The sequencer's
  state cleanup (`CHERRY_PICK_HEAD`, `AUTO_MERGE`) goes through the packed
  lock and fails, so those files stay in the turn-owned worktree gitdir — the
  turn removes them with plain `rm` and the next operation proceeds
  ([packed-refs-commit-lock.md](packed-refs-commit-lock.md)). A commit through
  the commit helper (`commit.draft()`, the gix path) works since OTTR-1400
  and OTTR-1465: with no packed-refs file and no stale `.git/packed-refs.lock`,
  gix's packed transaction has no lock to acquire and needs
  no write in the closed `.git`; the turn can create no new entry in `.git` at
  all, so the 2026-11-27 incident class (a planted `CHERRY_PICK_HEAD`) stays
  impossible and no control file (`commondir`, `shallow`, `index`, `hooks`)
  can be planted. A root `git pack-refs` can recreate the packed file; the
  next prepared run unpacks and removes it, and the supervisor names it
  meanwhile (section 2). The daemon writes `gc.packRefs = false` and the
  `maintenance.pack-refs` off keys into `.git/config`, so a turn's `git gc`,
  `gc --auto` or `git maintenance --auto` never starts `git pack-refs`.
- A ref *deletion* from the card worktree (`git branch -d`, `git tag -d`,
  `git fetch --prune` with a needed prune) fails loudly: it takes the packed
  lock, and the closed `.git` denies the create. Server-side deletions run as
  root and are unaffected.
- `git fetch` updates `refs/remotes`. `git stash` works through the sticky `refs`.
- A turn can plant a symref file, an OS symlink or a directory alias in its ref parts
  (`refs/heads/ott` and `refs/remotes`), and it can pre-create the whole `refs/ottr`
  staging namespace inside the sticky `refs/` (OTTR-1559). The invariant (OTTR-1553,
  [ref-write-redirect.md](ref-write-redirect.md)): every board ref write resolves each
  path component below the gitdir with `O_NOFOLLOW` and refuses a planted shape, and the
  board's fetches land in the server-owned `refs/ottr/fetch` staging namespace before a
  copy step writes the tracking ref through the same writer; the fetches that keep
  their staging destination (`fetchPrHead` into `refs/ottr/pr/<n>`, the merge-hold
  gate into `refs/ottr/gate/<b>`) verify that namespace with the same walk before the
  refspec runs and fail closed when it refuses. A planted alias in the tracking chain
  fails the write loudly; a hostile staging namespace is quarantined and rebuilt. The
  layout repair (`fixLayoutOwners`) quarantines a turn-created entry under
  `refs/ottr` instead of chowning it to root. The board's remote-tracking ref writes go
  through this writer, not git; its card-branch writes are no-deref `git update-ref`
  under flat names, and their reflog append is the open gap (OTTR-1571). A VM push passes only
  when `git symbolic-ref -q refs/heads/<branch>` exits with code 1 (the ref is plain
  or absent). The check runs before the push body arrives, so a symref planted in
  between is still followed (check-then-use); the residual is accepted because no run
  holds both the git-route VM token and host write access to `refs/heads`, and the
  decision is recorded in the spec.

The deep walk of the main working tree runs once. The daemon then writes the root-owned
marker `.git/ottr-main-protected` with the layout version it applied (`layout=<n>`).
A turn cannot create a file in the root-owned working tree dirs, so later runs walk only
`.git`. A marker older than the daemon's own layout version (every build before
OTTR-1661 wrote an empty marker), an unparseable one, and an absent one each cause one
new full walk, so a board upgraded from an old build gets the hard-link mode and gid
repair and the bounded copy on its already marked checkouts too. A run that opens a
main file (below) removes the marker.

At worker boot, `closeRootProjectDirs` keeps a project dir with the root-owned marker at
root:gid `0750`. A uid-owned project dir would let a turn rename `.git` before the next
protected run.
The per-run close before the protected layout covers the state-data root only:
`prepareRunOwnership(runDataRoots(), …)` hands `/data/<project>` to the project uid
(OTTR-1631). It never covers the workspace mount. The old two-root list chowned the
whole `/workspace/<project>` to the turn uid at every run start: the main working
tree, `.git/config`, `.git/hooks`, `.git/refs` and `refs/heads/main` were the turn
uid's for the seconds of run preparation (OTTR-1632 measured them live), and a fetch
in that window saw the foreign-owned `refs` and quarantined it whole. That was the
2026-12-26 16:02 incident, where the refs of a project left the checkout.

Boot keeps both container roots (`bootDataRoots`). Its per-root pass
(`closeRootProjectDirs`) respects the protected layout: a project dir with the
root-owned marker is re-rooted to `0:gid 0750` and its tree is never chowned. So boot
cannot hand a checkout to a turn uid. It covers the projects that carry no marker yet
and re-roots a project dir that a crash left uid-owned. The production lists live in
one exported place (src/turnUid.ts, with the `OTTR_WORKSPACE_ROOT` and
`OTTR_DATA_ROOT` env seams for tests), and src/worker.ts reads them.

The layout walks write nothing when the layout is already correct: a walk entry whose
owner, group and mode already match its role keeps its ctime (OTTR-1631). A run start
over a correct checkout changes neither the owner nor the ctime of `.git/config`,
`.git/refs`, `refs/heads/main` or the main working tree, and the once-per-marker
working-tree walk stays once per marker in practice.

Main-checkout runs: a run whose cwd is the project dir itself (interview, grill, trending
scout, inbox sweep) gets the same protected layout, with no write access to the main
working tree. The board lists the files a run may write in `mainFiles` (the worker request
field). Only the interview sets it, to `AGENTS.md`:

- When the file exists as a regular file with one link, the daemon gives it to the turn uid
  for the run.
- The project dir becomes root:gid `1770` for the run (sticky). The turn can create the
  file, or save it through a temp file and a rename over its own file. It cannot rename or
  remove `.git`, `.worktrees` or another root-owned entry.
- A symlink, a dir or an invalid name fails the run. A file with more than one link fails
  the run too, so a name that shares an inode never opens to the turn.

Hard links: while the turn owns the file it can link it into a turn part below `.git` (for
example `.git/objects/keep`). No path chowns a regular file with `nlink` 2 or more in
place, and no path chmods one in place either: the change would flip the inode's every
name and hand the main file back to the turn uid on later runs. The one rule everywhere: a
multi-linked regular file with the wrong owner is replaced with a fresh copy that has the
right owner (the turn uid in a turn part, root in the working tree). A working-tree file
with the right owner but a wrong gid or a group or other write bit gets the same fresh
copy. A file that already has the right owner, gid and mode stays as it is. The copy
streams between pinned fds.

The walk streams the copy under a byte budget of 1 GiB per walk. A refusal would fail
every later run of the project: a package manager hard-links big `node_modules` files
into a cache outside the project. The streamed copy heals an interview plant inside the
budget at that run's start. Git hard-links the objects of a local clone, so this
replacement is also their normal hand-over.

The turn uid can plant a sparse file of any size, or many links to one large file,
through its opened main files and the sticky project dir. The walk counts the size of
every multi-linked file that the project's turn uid owns and that it copies; each name
counts again. The copy loop counts the bytes it streams, not the size the walk stat'ed:
a source that grows past the remaining budget while the copy runs (the turn still holds
its second name) loses its temp copy and moves whole into the quarantine folder like the
files above the budget, so one walk streams at most the budget. The first file above the
remaining budget does not copy and does not fail the run: the walk renames it into the
quarantine folder in the closed `.git` (`ottr-quar-*`) and names the move in the log.
The name leaves the main tree, so the turn uid keeps no writable main file. Files with
another owner are not counted: a turn cannot create them. A link the walk quarantined
keeps its owner while the turn's other name exists: a chown would flip that name too and
a copy would spend the budget again, so the walk and the drift check skip the quarantined
`ottr-quar-*` entries. The owner repair applies the same rule with its own counter of
this shape, which also keeps its replacements from oscillating between two names. The
supervisor shows the quarantined files of a project in a board notice that leads with
the count and names the first files (section 2).

A run with `mainFiles` removes the marker, so the next worktree run walks the working tree
back to uid 0. No run gives the turn uid other main files or `refs/heads/<target>`.

Concurrent runs: a worktree run of one card restores the root-owned working tree while a
main-checkout run of the same project can still run. That run then loses write access to
the working tree. This is the intended order: the protected layout wins.

### 2. Supervisor tick

Each supervisor tick (`createSupervisor`, every 60 s) runs `mainCheckoutPass` for each
project with a git repo and a resolved `origin/<branch>` target. A manual (event) tick
runs it only for its project. `inspectMainCheckout` in src/mainCheckout.ts reads:

1. **Operation in progress**: `MERGE_HEAD`, `CHERRY_PICK_HEAD`, `REVERT_HEAD`,
   `rebase-merge`, `rebase-apply` in the main checkout's gitdir, with the file mtime.
   Since OTTR-1400 also a stale gitdir lock of any entry type
   (`index.lock`, and `packed-refs.lock` since OTTR-1465), and a
   packed-refs file that reappeared (a clone before the first prepared run, a
   root pack-refs; it breaks the commit helper until the next run).
2. **Ahead or diverged**: `refs/heads/<branch>` against `refs/remotes/origin/<branch>`,
   with the counts. Ahead means a fast-forward of origin. Diverged means both sides hold
   commits.
3. **Uncommitted files**: `git status --porcelain` of the main checkout (sealed git,
   capped list).
4. **Wrong owner** (uid 0 server only): a file in the protected layout that the turn uid
   owns, or a file in a turn-owned part (card gitdirs, objects, card refs) that another
   uid owns.
5. **Quarantined files**: the `ottr-quar-*` folders in the closed `.git` (a budget
   refusal moved hard-linked files there). The read stays at the first level: it
   lstat'ed the `.git` dir and each quarantine folder (a real directory of uid 0)
   and names the direct entries, so the notice shows the first level only. The
   notice leads with the count and the `.git` location, then the names up to the
   line length. This read runs first, so a broken git does not hide it; it repairs
   nothing.

Repairs (safe cases):

- A stale operation: no live turn of the project started before the state appeared, and
  the state is older than 2 minutes. The supervisor aborts it with `git <op> --abort`
  through sealed git (a rebase uses the existing sealed `abortRealRebase` recovery).
- A stale gitdir lock — `index.lock` (OTTR-1400) or `packed-refs.lock`
  (OTTR-1465, the lock a helper killed mid-commit leaves; its EEXIST acquire
  breaks every later commit helper commit): the same keep-predicate as an
  operation,
  and the supervisor removes it without ever unlinking the shared name — the
  entry moves atomically into a root-only quarantine inside the git dir, the
  checks (regular file, at least 2 minutes old, still carrying the inspected
  mtime) run against the quarantined inode, and only that private path is
  unlinked; a refusal moves the original back or names where it sits. A lock a
  live server git creates or replaces during the call is never deleted. A
  symlink or a directory at the name gets the notice, never the removal. A
  re-appeared `packed-refs` file is a notice until the daemon's next run
  unpacks it.
- A wrong owner: the supervisor sets the owner the layout requires (`fixLayoutOwners`).
- An ahead main: the supervisor pushes it through `serverMergePush` (the Push to origin
  path) only when all of these hold: no merge turn of the project runs or prepares, the
  main-hold latch is clear (a latch covers its tip and every descendant), and the local tip equals a merge receipt (the
  `mainBase` of a done or merging card). A merge settle writes that receipt only for a
  head the board set (work-turn-main-guard.md "Receipt invariant"). An ahead main with no
  receipt is not safe: it holds commits that no card made and no check reviewed
  (sync-commit-hygiene.md), so it becomes a notice.

Each other case becomes one board notice with the exact state, for example
`ottr: main checkout has CHERRY_PICK_HEAD (since 2026-11-27T10:02:11Z) and a turn that
started before it still runs; the supervisor did not abort it.` A repair also gives one
notice that names what it did. Notices dedupe by project and finding, expire after 24
hours, and keep at most 20 entries, like the other notice rings. The app shows them in
`warnings`.

### 3. Board report

`scripts/board-report.ts` of the check-ottr-board skill imports `inspectMainCheckout`,
`ownerFindings` and `describeFinding` from the same candidates as the scheduler import
and prints a `## Main checkout findings` section with one line per finding. The owner
findings are the same `layoutOwnerDrift` read that the supervisor uses, so a wrong owner
in a card gitdir shows in the report too. The report stays read-only: it repairs nothing.

## Boundaries and error cases

- Gitless projects, an unresolved target, and a target without `origin/` give no
  findings. A git failure gives one notice with the error text and no repair.
- A non-root board (development) applies no layout and checks no owners. The other checks
  run.
- The supervisor never pushes a diverged main, never forces, and never pushes while a
  merge runs.
- The supervisor deletes no file except the operation state that git's own abort removes.
- `refs/remotes` stays turn-writable. A turn can write a false `origin/<target>` tracking
  ref. The push itself goes to the pinned origin and never forces, so a false tracking ref
  can only make a push fail or skip.
- Server git commands (uid 0) can create root-owned files in turn-owned parts. The
  board's `git` helper restores the layout owner (`restoreLayoutOwners`, `fixLayoutOwners`)
  after each subcommand that can write in a registered project's checkout or card worktree.
  The VM push's `receive-pack` does the same after it ends (OTTR-1485). The tick (60 s)
  repair stays as the safety net for git that runs outside the helper.
- The bell shows a repair notice as `<project>: <first sentence>` with a check mark and a
  Repaired chip. Repairs of the same project and finding share one row with a count, and
  their full texts are under Details.

## Acceptance checks

1. Real git: a planted `CHERRY_PICK_HEAD` in a main checkout with no live turn is aborted
   by the tick, and the next server push works.
2. Real git: an ahead main whose tip is a merge receipt is pushed to a bare origin.
3. Real git: a diverged main gives the notice, and origin does not move.
4. Real git, real second uid (root only): the turn uid cannot update
   `refs/heads/main`, and it can commit on its card branch.
5. Sequence test on a data-repo fixture: a work turn's commit on main is refused by the
   layout, and the tick's notice names nothing to repair.
6. `scripts/board-report.test.ts` shows the findings section for a planted operation.

## Server steps that replace the old turn writes (approved 2026-11-30)

The operator approved both prompt drafts. The two turns no longer write main:

- **Push-retry rebase turn** (`rebaseRetryPrompt`): the turn rebases its card branch onto
  `origin/<branch>` in its worktree, runs the gates, and reports integrated. Local main
  stays at the rejected merge until then, so the push hold keeps the other merges out as
  before. At the push, the server moves local main only when all of these hold: the card
  has `pushRetries > 0`, live local main equals the card's merge receipt (`mainBase`), the
  card head contains `origin/<branch>`, and the card head is no descendant of local main.
  Then the server resets local main to `origin/<branch>` (`resetBranchTo`, recorded as a
  receipt), and the normal server push fast-forwards it to the card head and pushes. Any
  other state takes the normal push path, which fails closed when it cannot fast-forward.
- **Interview, non-PR project** (`rulesInterviewPrompt`): the turn saves `AGENTS.md` and
  does not commit. After an answered report, the server lands the file on the target with
  `landFileOnTarget`: it builds the commit on `origin/<branch>` (`commitFileOnBranch` on
  the card branch), moves local `<branch>` to it with the expected old value, resets the
  index entry of the file, and pushes through `serverMergePush`. A local main that differs
  from `origin/<branch>`, or a checkout on another branch, gets no commit and parks the
  card with the reason. An ignored file (local-only, `.git/info/exclude`) or an unchanged
  file gives no commit. The card records the landed commit as its `mainBase`, so a failed
  push is retried by the supervisor's ahead-main repair. A local-only target (a bare
  branch name, no `origin/`) gets the commit on that local branch and no push. A project
  with no target parks the card with the reason. The server reads the file without a
  symlink follow (a regular file, at most 1 MiB) and hashes the bytes through stdin, so a
  turn that swaps `AGENTS.md` for a symlink to a root-only file gets a refusal and no blob.

Prompt text after the change:

- `rebaseRetryPrompt`: "In your worktree, rebase <card branch> onto origin/<branch>
  (resolve conflicts keeping both intents), run the gates again, and report integrated
  (summary is one line). Do not run git in the main checkout: after your report, the
  server fast-forwards <branch> to your branch head and pushes it again."
- `rulesInterviewPrompt`, non-PR project: "Save the file only and do not commit: the board
  commits it on the target branch and pushes it. If we agree the file stays local-only,
  add /AGENTS.md to .git/info/exclude, and the board commits nothing." The last sentence
  keeps the local-only choice that the old prompt gave.

## Non-goals

- No change to the merge order or to review holds.
- No new npm dependency, no schema change.
- No change to src/prompts.ts wording beyond the two approved texts above.

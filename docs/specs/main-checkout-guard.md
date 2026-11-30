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
| Per-run ownership | `prepareRunWorkspace` (worker daemon, local merge prepare) | owner and mode of the project dir, `.git`, the run's cwd | daemon (0) |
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
| `.git` | 0, group = turn gid | `0750` |
| every `.git` entry not named below (`HEAD`, `config`, `index`, `packed-refs`, `hooks`, `info`, `refs/heads/<target>`, `refs/tags`, `logs/HEAD`, ...) | 0 | group and other write bits cleared |
| `.git/info/exclude` | turn uid | unchanged (a local-only `AGENTS.md` goes in this file; it only changes what git ignores) |
| `.git/refs`, `.git/logs`, `.git/logs/refs` | 0, group = turn gid | `1770` (sticky: a turn can add a new entry, for example `refs/stash`, but it cannot rename or remove an entry it does not own) |
| `.git/refs/heads`, `.git/logs/refs/heads` | 0, group = turn gid | `0750` |
| `.git/objects`, `.git/worktrees`, `.git/lfs`, `.git/rr-cache`, `.git/refs/heads/ott`, `.git/logs/refs/heads/ott`, `.git/refs/remotes`, `.git/logs/refs/remotes` | turn uid (recursive) | as git writes them |

The daemon creates `refs/heads/ott`, `logs/refs/heads/ott`, `refs/remotes` and
`logs/refs/remotes` when they are absent. It creates a header-only `packed-refs` when it is
absent, because a turn could otherwise create one.

Consequences for the turn uid:

- `git update-ref refs/heads/<target>`, `git merge` or `git commit` in the main checkout,
  `git cherry-pick` in the main checkout, and `git branch <name>` outside `ott/` fail. Git
  prints the refusal with the path, for example `cannot lock ref 'refs/heads/main':
  Unable to create '.../refs/heads/main.lock': Permission denied`. That is the clear error.
- A commit in the card worktree works. Git also prints the harmless line
  `error: Unable to create '.../packed-refs.lock': Permission denied`, because the commit
  clears its pseudo-refs through a packed-refs transaction. The commit exits 0.
- `git fetch` updates `refs/remotes`. `git stash` works through the sticky `refs`.

The deep walk of the main working tree runs once. The daemon then writes the root-owned
marker `.git/ottr-main-protected`. A turn cannot create a file in the root-owned working
tree dirs, so later runs walk only `.git`. A main-checkout run (below) removes the marker.

At worker boot, `closeRootProjectDirs` keeps a project dir with the root-owned marker at
root:gid `0750`. A uid-owned project dir would let a turn rename `.git` before the next
protected run.

Main-checkout runs: a run whose cwd is the project dir itself (interview, grill, trending
scout, inbox sweep) gets an open working tree, and `.git` stays protected:

| Path | Owner | Mode |
|---|---|---|
| project dir | 0, group = turn gid | `1770` (sticky: the interview can create `AGENTS.md`, but it cannot rename or remove `.git` or `.worktrees`) |
| main working tree: every entry except `.git` and `.worktrees` | turn uid (recursive) | unchanged |
| `.git`, `.worktrees` | as in the protected layout | as in the protected layout |

The marker goes, so the next worktree run walks the working tree back to uid 0. A turn of
a main-checkout run therefore can edit files, but it cannot commit, merge, cherry-pick or
move a ref other than its own `ott/` branches. No run gives the turn uid
`refs/heads/<target>` any more.

Concurrent runs: a worktree run of one card restores the root-owned working tree while a
main-checkout run of the same project can still run. That run then loses write access to
the working tree. This is the intended order: the protected layout wins.

### 2. Supervisor tick

Each supervisor tick (`createSupervisor`, every 60 s) runs `mainCheckoutPass` for each
project with a git repo and a resolved `origin/<branch>` target. A manual (event) tick
runs it only for its project. `inspectMainCheckout` in src/mainCheckout.ts reads:

1. **Operation in progress**: `MERGE_HEAD`, `CHERRY_PICK_HEAD`, `REVERT_HEAD`,
   `rebase-merge`, `rebase-apply` in the main checkout's gitdir, with the file mtime.
2. **Ahead or diverged**: `refs/heads/<branch>` against `refs/remotes/origin/<branch>`,
   with the counts. Ahead means a fast-forward of origin. Diverged means both sides hold
   commits.
3. **Uncommitted files**: `git status --porcelain` of the main checkout (sealed git,
   capped list).
4. **Wrong owner** (uid 0 server only): a file in the protected layout that the turn uid
   owns, or a file in a turn-owned part (card gitdirs, objects, card refs) that another
   uid owns.

Repairs (safe cases):

- A stale operation: no live turn of the project started before the state appeared, and
  the state is older than 2 minutes. The supervisor aborts it with `git <op> --abort`
  through sealed git (a rebase uses the existing sealed `abortRealRebase` recovery).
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

`scripts/board-report.ts` of the check-ottr-board skill imports `inspectMainCheckout` and
`describeFinding` from the same candidates as the scheduler import and prints a
`## Main checkout findings` section with one line per finding. The report stays
read-only: it repairs nothing.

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
- Server git commands (uid 0) can create root-owned files in turn-owned parts while a turn
  runs. The next tick (60 s) repairs the owner.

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
  push is retried by the supervisor's ahead-main repair.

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

# Ref-write redirect (OTTR-1553)

The board's git runs as root. The protected layout (docs/specs/main-checkout-guard.md,
`TURN_PARTS` in src/turnUid.ts) makes `.git/refs/heads/ott` and `.git/refs/remotes`
(and their logs) owned by the project uid, so a turn can plant any entry there: a
symref file (`ref: refs/heads/main`), an OS symlink, or a directory alias
(`refs/remotes/origin -> ../heads`). OTTR-1545 passed `--no-deref` to the four board
`update-ref` writes and made `handleGit` refuse a VM push on a planted symref. This
card closes the sinks that remain.

## Verified sink census (git 2.47.3, scratch repos, 2026-12-24)

| # | Sink | Plant shape | Observed |
|---|---|---|---|
| 1 | `pinnedFetch`, `fetchOriginBranch` refspec into `refs/remotes/origin/<b>` | symref file at the destination leaf | fetch follows it; `refs/heads/main` force-moves to origin's tip |
| 2 | the same fetches, and any `git update-ref` write under `refs/remotes/origin/` | directory alias `refs/remotes/origin -> ../heads` | the write lands in the aliased directory: a fetch or an `update-ref` create moves `refs/heads/main` (verified), `update-ref --no-deref -d` deletes `refs/heads/ott/x` through the alias (verified) |
| 3 | `fetchPrHead` into `refs/ottr/pr/<n>` | turn pre-creates `refs/ottr` inside the sticky `refs/` (1770) and plants a symref leaf | the fetch follows it (same class as 1; found in this card's census, not in the task text) |
| 4 | `recordLandedPush`, `pushBranch` post-push write, `deleteRemoteBranch` tracking delete | the alias of 2 | each traverses the turn-owned parent chain |
| 5 | `mergeHoldMismatch`, `mergeHoldLanded` refspec into `refs/ottr/gate/<b>` (OTTR-1559) | turn pre-creates `refs/ottr` inside the sticky `refs/` and plants a symref leaf `gate/<b> -> refs/heads/<b>` | the fetch follows it; `refs/heads/<b>` force-moves to origin's tip outside the merge flow (verified at d7c30d00 on a guarded Linux host) |
| 6 | `resolveTarget`'s default-branch read, `git symbolic-ref refs/remotes/origin/HEAD` (OTTR-1572) | turn rewrites the loose symref file in the turn-owned `.git/refs/remotes` to `ref: refs/remotes/origin/other` | no ref write redirects, but the merge target itself moved: `resolveTarget(main, true, originUrl)` answered `origin/other` (verified probe at OTTR-1559), so the merge turn rebased onto that branch and `serverFastForward` wrote and pushed its `refs/heads/<name>`. Closed on OTTR-1572: the board resolves the default branch from a server capture over the pinned origin URL (`git ls-remote --symref <pin> HEAD`, docs/specs/merge-target-branch.md); the plantable symref read runs only while no capture exists |

Verified safe (no change needed):

- `update-ref --no-deref` on a leaf symref file replaces the file with the sha; the
  pointed-to ref keeps its value.
- `update-ref` (with or without `--no-deref`) on a leaf OS symlink replaces the link
  with a regular ref file (lock file plus rename); `update-ref -d` unlinks the link
  itself. A leaf OS symlink therefore cannot redirect an update or a delete.
- `commitFileOnBranch` writes only `refs/heads/<branch>`, a leaf under
  `refs/heads/ott`. The turn owns that directory but cannot alias it: its parent
  `refs/heads` is root-owned `0750` and a rename needs write on the parent. Both leaf
  shapes are safe.
- `landFileOnTarget` and `landFilesOnTarget` write only `refs/heads/<target>`
  (root-owned).

## Board fetch and ref-write census (OTTR-1559)

Every git fetch and every ref write the board runs as root, with the reason a planted
symref or planted directory cannot redirect it. Probes ran on git 2.47.3 scratch repos.
Four sites were redirectable and are fixed on this card: the merge-hold gate fetches,
`behindMain`, and the two card-branch creates. Two gaps are still open (below the
tables): the reflog append that comes with a ref write, and the merge target that
`origin/HEAD` names.

Layout facts the reasons use: the turn owns `refs/heads/ott` and `refs/remotes`;
`refs/heads`, `refs/tags` and the rest of `.git` are root-owned. `.git/refs` is sticky, so
a turn can create a new entry there but cannot rename or remove a root-owned one. `git
init` creates `refs/tags`, and `pack-refs`, `tag -d` and `gc` keep it (probe).

Fetches:

| Fetch | Destination | Why a plant cannot redirect it |
|---|---|---|
| `fetchOriginBranch`, the src/worktree.ts fetch loop | `refs/ottr/fetch/<b>` staging, then `writeServerRef` | `ensureFetchStageDir` quarantines and rebuilds the namespace before the fetch. The fetch names the pinned URL, and a URL fetch with an explicit refspec runs no opportunistic tracking update (probe: alias `refs/remotes/origin -> ../heads` planted, `git fetch <url> +refs/heads/main:refs/ottr/fetch/main`: `refs/heads/main` kept its sha, the staging ref took origin's tip) |
| `fetchPrHead` | `refs/ottr/pr/<n>` | the same staging walk (`ensureFetchStageDir`) |
| `mergeHoldMismatch`, `mergeHoldLanded` | `refs/ottr/gate/<b>` | the same staging walk (OTTR-1559, sink census row 5) |
| `behindMain` (app.ts, the update banner) | FETCH_HEAD only | was the one name-based board fetch: `git fetch origin main` also updates the tracking ref, and that update followed the alias and moved `refs/heads/main` to origin's tip (probe). Now `git fetch --refmap= origin main`: the empty refmap removes the tracking update (probe: alias planted, main kept its sha), and the reads use FETCH_HEAD inside the closed `.git`. An explicit staging refspec alone is not enough: the tracking update still ran (probe: alias planted, main moved) |
| `planRelease`, `claimedTagSha` (`git fetch --tags <pinnedUrl>`) | `refs/tags/<tag>` | a URL fetch updates no branch. A turn cannot plant under `refs/tags` (layout facts above). That ownership is the guard, not git: git follows a `refs/tags -> heads` alias for a new tag (probe: a tag fetch created the branch `v9` through it). A leaf symref there was not followed (probes: to an existing branch, and dangling) |
| `fetchFork`, the forks upstream fetch | `refs/heads/pr-<n>`, `refs/heads/upstream` in the fork cache repo | the cache repos live under the server state dir (`store.serverDir/forks/<id>.git`), outside every project checkout and worker root: no turn can write there |
| VM guest git (vmGuest.ts) | inside the guest | the guest sees worktree files only through `cloneFiles` and holds no route to the host main checkout (recorded boundary) |

Ref writes:

| Write | Destination | Why a plant cannot redirect it |
|---|---|---|
| `recordLandedPush`, `pushBranch` post-push, `deleteRemoteBranch`, `fetchOriginBranch` landing | `refs/remotes/origin/<b>` | the hardened writers (`writeServerRef`, `deleteServerRef`): O_NOFOLLOW per component, a planted shape refuses loud |
| `commitFileOnBranch` | `refs/heads/ott/<card>` via `update-ref --no-deref` | the card branch name is flat, and the turn cannot alias `ott` itself (`refs/heads` is root-owned); a leaf symref or symlink is replaced, a directory fails loud |
| `addWorktree` (card worktree create) | `refs/heads/ott/<card>` via `update-ref --no-deref <ref> <base> ""`, then `worktree add --detach` and `symbolic-ref HEAD` | `worktree add -b` followed a dangling symref planted at the name and created its target, and so did `worktree add <path> <branch>` for a name that does not resolve, which creates it from `origin/<branch>` (a decoy `refs/remotes/<branch>` made a short-name check skip the create) (probes; fixed). The check reads the exact ref, the create-only write replaces a plant, no branch name reaches `worktree add`, and a symref to an existing branch refuses the write ("reference already exists"). The add and the `HEAD` attach defer the owner restore to the checkout's `reset`, so the new admin entry is root-owned while root writes into it; a turn cannot swap it for a symlink unless another owner restore runs in the same milliseconds |
| `landPostReleaseCommand` | `refs/heads/ott/post-release-<id>` via `update-ref --no-deref <ref> <sha> ""` | `git branch` followed a dangling symref planted at the name (probe; fixed). The name is flat: under the earlier `ott/post-release/<id>`, a turn could alias the `post-release` directory and redirect the create (probe: `post-release -> ..` created `refs/heads/CARD-1`) |
| `checkoutFresh`, `syncWorktreeTo` (VM push), `staleOp` `--quit` | no ref | both `reset --hard` calls run through `sealedGit`, whose stub has a detached `HEAD` and an empty `refs/`; `--quit` only removes sequencer state |
| `landFileOnTarget`, `landFilesOnTarget`, the rebase retry's CAS write (live-refs stub) | `refs/heads/<b>` with an expected old value | `refs/heads` is a closed root-owned namespace: the turn cannot plant anything inside it |
| `serverFastForward` (`git branch`, `git branch -f`, `git merge --ff-only`) | `refs/heads/<target>` | `refs/heads` is closed, so no plant sits at the write. The name is the project's `targetBranch`; when that is unset it is what `refs/remotes/origin/HEAD` names, and a turn can write that symref to another origin branch (probe: `resolveTarget` answered `origin/other`; open, OTTR-1572) |
| worktree cleanup and release scratch removal (`git branch -D`) | `refs/heads/ott/<card>`, the release scratch branch | `branch -D` deletes the leaf itself: the pointed-to branch survives (probe: leaf `ott/x -> refs/heads/main`) |
| main-checkout ops (`merge`, `cherry-pick`, `revert`, `rebase` as root) | `refs/heads/<b>`, `HEAD`, sequencer files | all inside the closed `.git`: the turn can create no entry there outside its turn parts |
| `tagReleasePart` (`git tag -a <version>`) | `refs/tags/<version>` | a turn cannot plant under `refs/tags` (layout facts above); an existing leaf refuses the write ("tag already exists") |
| release tag publish (`git push <pinnedUrl> refs/tags/<v>`) | origin's refs only | a push by URL updates no local tracking ref (probe: leaf `refs/remotes/origin/main -> refs/heads/watch`, fast-forward push by URL, `refs/heads/watch` kept its sha). A push by remote name does follow the leaf (probe: watch moved), and the board never pushes by name |
| VM push (`handleGit` receive-pack) | `refs/heads/<branch>` on the board | `refs/heads` is closed; the pre-body `symbolic-ref` check refuses a planted symref (residual race recorded below) |
| `gitInitWithCommit` and the app's first commit | `refs/heads/main` of a fresh project checkout | the write happens before the first run exists: no turn has had the checkout to plant in |
| `git branch -u` (upstream wiring) | `.git/config` | writes config only, inside the closed `.git` |

The rule behind the `behindMain` row: a fetch by remote name maps fetched refs through
`remote.<name>.fetch` and updates the tracking refs, following a planted alias;
`--refmap=` removes that mapping. A fetch by URL has no configured refspec and writes no
tracking ref. After this card, every board fetch names the pinned URL or uses `--refmap=`.

Open gaps: (OTTR-1571) the reflog append that comes with a ref write follows symlinks. The
turn owns `logs/refs/heads/ott`, `logs/refs/remotes` and the worktree admin dirs, so a
planted log symlink makes a root ref write append to its target (probe: `git update-ref`
appended to a file outside the repo; `core.logAllRefUpdates=false` does not stop it). The
hardened writers write no reflog; the other card-branch writes still do. (OTTR-1572)
closed: the default-branch read that chose the merge target moved to a server capture
over the pinned origin URL (census row 6, docs/specs/merge-target-branch.md).

## Chosen design

The mechanisms:

1. **Hardened server ref writers** (`writeServerRef`, `deleteServerRef`). They resolve
   every path component below the gitdir through pinned per-component opens
   (`/proc/self/fd/<fd>/<name>` with `O_PATH|O_NOFOLLOW|O_DIRECTORY`, the pattern
   turnUid.ts uses). A symlink at any component fails the write with an error naming
   the ref (fail closed). The write creates `<leaf>.lock` with
   `O_CREAT|O_EXCL|O_NOFOLLOW`, writes one `<sha>\n` line, and renames it onto the
   leaf, which atomically replaces whatever shape sits there. A delete unlinks the
   leaf. On the root host the delete refuses when the gitdir holds a `packed-refs`
   file: the protected layout has none, the supervisor's repair owns one that
   returns, and the refusal names the file (OTTR-1568). Where the server is not
   root the turn shares its uid and the hardened walk protects nothing, so
   `deleteRemoteBranch` keeps git's own `update-ref --no-deref -d`, which removes
   the loose and the packed shape behind git's own locks. A lock at the leaf is retried through git's own default lock
   window (`core.filesRefLockTimeout`, 100 ms), then refuses with git's own wording
   (`cannot lock ref …`), the same refusal git's own update produced. A live holder
   (a turn's concurrent fetch) releases inside the window; a leftover lock gets the
   refusal (OTTR-1568: before the window, one momentary lock failed the write at
   once). The lock is
   released on every error exit after the create (write, close, rename); a crash
   between the create and the rename leaves it behind like git's own crash does, and
   the refusal names it. Root may traverse turn-owned real directories; it can never be redirected by
   one. After each write the caller restores the layout owner
   (`restoreLayoutOwners(mainPath)`), the same contract the git helper follows.
2. **Fetch staging.** Before a fetch into `refs/ottr/**`, the helper verifies the
   destination namespace (`ensureFetchStageDir`): every directory component must be a
   real directory owned by the server uid (0 on the board; a parameter, so tests pass
   their own uid). A hostile shape (symlink, wrong owner, wrong type) is renamed into a
   quarantine directory inside the closed `.git` (`ottr-quar-*`, the convention
   removeStaleLock uses) and the directory is recreated. The leaf must be absent or a
   regular server-owned file holding one hex sha; anything else moves to the
   quarantine. `pinnedFetch` and `fetchOriginBranch` then fetch with the refspec
   `+refs/heads/<b>:refs/ottr/fetch/<b>`, read the staging sha with
   `git rev-parse refs/ottr/fetch/<b>^{commit}`, and land it in
   `refs/remotes/origin/<b>` through `writeServerRef`. `fetchPrHead` verifies its
   `refs/ottr/pr/<n>` chain and keeps its destination. The merge-hold gate fetches
   (`mergeHoldMismatch`, `mergeHoldLanded`, OTTR-1559) verify the `refs/ottr/gate/<b>`
   namespace the same way and fail closed (a mismatch, a park) when it refuses. The
   recordLandedPush, pushBranch and deleteRemoteBranch writes go through the hardened
   writers instead of `git update-ref`.
3. **No staging plant is chowned in place (OTTR-1559).** The layout repair
   (`fixLayoutOwners`, reached through `restoreLayoutOwners` after every non-read-only
   board git call and through the supervisor's owner pass) used to chown a
   turn-created entry under `.git/refs/ottr` to root: `layoutRole` names the namespace
   "server", so the plant was laundered into server state. The repair now moves the
   topmost turn-owned entry there whole into a root-only `.git/ottr-quar-<random>/`
   (contents kept) and repairs nothing inside it in that pass; a later pass gives the
   moved copy to root, where no git path reads it. The run-start protection walk
   (`protectPinned`) still gives such entries to root: the stage check's shape rules (no
   symlinks, a hex-sha leaf), not ownership, refuse a plant there.
4. **Card-branch creates (OTTR-1559)** are create-only, no-deref writes (`git update-ref
   --no-deref <ref> <sha> ""`) under flat names in `refs/heads/ott`.

Guarantee: no board ref write follows a planted ref or traverses a planted directory. A
planted alias in the tracking chain fails the write loudly. A hostile staging namespace
is quarantined and rebuilt, then the fetch proceeds. The reflog append is not covered
(OTTR-1571).

Consumers stay unchanged. The staging copy leaves `refs/remotes/origin/<b>` holding
exactly what the fetch refspec wrote before, so every read of the tracking ref behaves
as today. The board's fetches and tracking writes no longer append to
`logs/refs/remotes/**`: a planted reflog alias could forge entries into
`logs/refs/heads/**` (the same redirect class), and the turn's own fetches still write
their reflogs. `refs/ottr/fetch/<b>` gets no reflog (git auto-logs only `refs/heads`,
`refs/remotes`, `refs/notes` and `HEAD`).

## VM push (case 3) decision

`handleGit` (src/gitHttp.ts) checks `git symbolic-ref -q refs/heads/<branch>` before
the push body arrives; receive-pack applies the update later, so a symref planted in
between is followed. The choice is a behavior call, recorded here: **keep the check as
defense in depth; accept the residual race; no code change on this card.** Reasons:

- A check cannot close the race, and apply-time enforcement does not exist: git
  receive-pack offers no apply-time symref refusal, and the board pins
  `hooksPath=/dev/null`, so no pre-receive hook can be injected either.
- The trust boundary is the real guard. `startRun` (src/runner.ts) issues the
  git-route VM token only for `o.vm` runs; a classic run gets `memoryGrant`
  (src/vmTokens.ts), whose sentinel fields can never satisfy the git endpoint's
  checks; `gateTurnStart` (src/turn.ts) fails closed for a microVM turn. No run holds
  both the token and host write access to `.git/refs/heads/ott`.
- Deployment fact: the VM guest sees worktree files only through `cloneFiles`
  (src/runner.ts forwards a bounded text list; src/vmGuest.ts writes it into the
  guest). The guest path recorded here cannot reach the host main checkout.
- An actor that could write `refs/heads/<branch>` on the host would defeat every root
  ref write in the repository (the layout-drift class), not only the VM push. A
  VM-push-local structural fix closes nothing real.

## Alternatives considered

- **(a) Stage the fetch, copy with plain `git update-ref --no-deref`.** Rejected as
  stated: the copy still traverses the turn-owned parent, and the verified alias
  redirects it into `refs/heads`. Adopted only together with the O_NOFOLLOW writer.
- **(b) Server-owned tracking refs; the turn's own fetch writes another namespace.**
  Rejected: it needs a config refspec change, and the turn's workflows (`git fetch
  origin`, rebase onto `origin/<branch>`, ahead/behind status) read
  `refs/remotes/origin/<b>`. Every server consumer of tracking state would migrate,
  with turn-visible regressions.
- **(c) Supervisor drift check plus an lstat walk before each root ref write.**
  Rejected as the primary defense: it is check-then-use, and an active toggler between
  walk and write wins. Its sound core (refuse a symlink at every component) is adopted
  structurally: the refusal happens at open time (`O_NOFOLLOW`), not as a separate
  check.
- **(d) Stop making `refs/remotes` a turn part.** Rejected: the turn's own `git fetch`
  (AGENTS.md work-turn step 4) updates `refs/remotes`. A root-owned `refs/remotes`
  fails every turn fetch with EACCES and breaks the documented rebase and status
  workflows.

## Boundaries and error cases

- Platform: the hardened path runs only on the hosts confine.ts guards (`process.platform === "linux" && existsSync("/proc/self/fd")`). Everywhere else — Windows, macOS, a host without procfs — the helpers keep the pre-OTTR-1553 git behavior: the fetches use the tracking-refspec destination and the tracking writes use `git update-ref --no-deref`. Those hosts run no turn-uid layout, so the turn-owned plant class cannot exist there. The new tests carry the same skip guard, and `setRefGuarded` (a test seam, the `setLayoutOwnerProjects` pattern) exercises the fallback everywhere.
- A planted alias anywhere in the tracking chain: the write fails with an error naming
  the ref and the shape. The operation reports failed or skipped like any other git
  failure. The board does not repair turn-owned chains; the plant is turn state, and a
  repair belongs to the supervisor's drift check (non-goal here).
- A hostile staging namespace: quarantined under `.git/ottr-quar-<random>/` and
  rebuilt; the fetch proceeds. This path never deletes quarantine contents.
- The staging sha cannot be read after a successful fetch: the fetch helper returns
  the error text and no tracking write runs (fail closed).
- `recordLandedPush` returns the bookkeeping write's error text to its callers; they
  append it to the push output, so a landed push is never misreported as failed
  (today's `update-ref` failure vanished silently).
- `deleteRemoteBranch`'s tracking delete reports its failure (OTTR-1568): the root
  host returns `deleteServerRef`'s refusal text (a planted chain, a returned
  `packed-refs` file, a lock held past the window), and a host where the server is
  not root returns git's own `update-ref --no-deref -d` error text. The remote
  branch delete is still the card-end fact, and callers log the text without
  treating it as a card-end failure.
- Non-root hosts (development): `restoreLayoutOwners` and the layout are no-ops; the
  writers still refuse symlink components (the refusal is uid-independent).
- FETCH_HEAD: the board's fetches still write `.git/FETCH_HEAD` (the `.git` dir is
  closed; the turn cannot plant it). Only the refspec destination changes.

## Acceptance checks

1. In src/worktree.test.ts, a symref file `ref: refs/heads/main` planted at
   `refs/remotes/origin/main`: `fetchOriginBranch` and the path that reaches
   `pinnedFetch` run; `git rev-parse refs/heads/main` prints the sha it had before the
   run, and the tracking ref carries origin's tip afterwards. Each test fails on the
   code before the fix.
2. The same for the OS symlink `refs/remotes/origin -> ../heads`.
3. A planted alias: `recordLandedPush`, `pushBranch`'s post-push write and
   `deleteRemoteBranch` leave `refs/heads/ott/<x>` and `refs/heads/main` untouched;
   the tracking write reports its failure.
4. `ensureFetchStageDir` quarantines and rebuilds a hostile `refs/ottr` (wrong owner,
   planted symlink, planted symref leaf); the fetch then succeeds and main is
   untouched.
4a. (OTTR-1559) In src/worktree.test.ts, a symref `ref: refs/heads/main` planted at
   `refs/ottr/gate/main`: `mergeHoldMismatch` and `mergeHoldLanded` run with the
   plant live, `refs/heads/main` keeps its sha, and both refuse (a mismatch, a park).
   The test fails at d7c30d00, where the fetch force-moves the branch to origin's tip.
4b. (OTTR-1559) In src/turnUid.test.ts, a turn-owned `refs/ottr/gate/main` symref
   plant under a protected layout: `fixLayoutOwners` moves the plant whole into
   `.git/ottr-quar-<random>/` (bytes and owner untouched) instead of chowning it to
   root, `refs/ottr` is gone, and `refs/heads/main` keeps its value. The next pass gives
   the moved copy to root and leaves no drift.
4c. (OTTR-1559) In src/app.test.ts, the directory alias `refs/remotes/origin ->
   ../heads` planted before `behindMain`: the banner still reports the fetched commit
   through FETCH_HEAD and `refs/heads/main` keeps its sha. The test fails on
   origin/main, where the tracking update follows the alias and moves the branch.
4d. (OTTR-1559) In src/worktree.test.ts and src/release.test.ts, a dangling symref
   planted at the card branch (`createWorktree`) and at the post-release branch
   (`landPostReleaseCommand`): the create replaces the plant and the planted target is
   never created. A decoy blob at `refs/remotes/<branch>` plus a commit at
   `refs/remotes/origin/<branch>` changes nothing: the card branch lands at its base.
   These tests fail without the fix. A branch that another worktree holds still refuses.
5. `fetchPrHead` with a planted symref at `refs/ottr/pr/<n>`: main is untouched.
6. `bun test src/worktree.test.ts src/gitHttp.test.ts` exits 0 and `bun run check`
   exits 0.
7. docs/specs/main-checkout-guard.md names the new invariant instead of the narrower
   OTTR-1545 sentence.
8. (OTTR-1568, operator decision) In src/worktree.test.ts: `deleteRemoteBranch`
   after `pack-refs --all --prune` ends the tracking ref where the server is not
   root (git's own delete; `git rev-parse --verify` fails) and refuses naming
   `packed-refs` on the root host (requires uid 0). A child process holds the ref
   lock and releases it after about 30 ms: the hardened write and the tracking
   delete both succeed. The retry window measures with performance.now().

## Non-goals

- No drift-repair sweep of planted shapes in turn-owned chains (the writes fail
  loudly; the supervisor's drift check owns repairs).
- No consumer migration off `refs/remotes/origin/*`. The advisory threat model stays:
  a turn can write false tracking values, and the board's pushes never force.
- No change to the VM push guard's code path.
- No new npm dependency, no schema change, no prompt change.

## Risks

- The staging copy sits between the fetch and its consumers. A failed copy degrades a
  fetch into a warning exactly like a failed fetch today; no consumer sees a partial
  state, because the copy is one rename.
- Board tracking updates no longer write reflog entries; nothing in src reads
  `logs/refs/remotes`.
- The hardened writer re-implements one loose-ref write (`<sha>\n`). The board writes
  only card and tracking refs this way today; packed-refs is absent by the protected
  layout, and a returning packed-refs file does not change the loose write (a loose
  ref wins over a packed one). A delete refuses a returned packed-refs file instead
  of rewriting it (OTTR-1568; a hand rewrite raced a concurrent pack, the board's
  second-model check).
- The quarantine rename moves a hostile directory atomically; its contents stay until
  an operator or a sweep removes them.

## The reflog sink guard (OTTR-1571)

A second sink redirects where a ref *log line* lands: git appends a ref update's
reflog with `O_APPEND|O_CREAT` and follows symlinks, so a turn-planted symlink at
`.git/logs/refs/heads/ott/<branch>` (or at `.git/logs/refs/remotes/...`, or at
`.git/logs/HEAD`, or at a card worktree's `.git/worktrees/<card>/logs/HEAD`)
redirects the append to the link target, at any path root can write. Measured with
git 2.47.3 (`git update-ref --no-deref refs/heads/ott/a HEAD` through the plant
appends to the outside file, exit 0).

### Design: walk the log path, refuse the plant, change nothing

`ensureReflogPathsSafe(mainPath, logRels)` in src/worktree.ts walks every component
of each `.git/logs/...` rel from the pinned gitdir with `O_NOFOLLOW` opens
(`pinServerChild`, the writeServerRef walk) and checks the leaf by fstat on an
`O_PATH|O_NOFOLLOW` open. A symlink at any component, a leaf that is neither a
regular file nor a directory (a FIFO root's O_APPEND would hang on), and a leaf file
with more than one link (a hard link the turn can keep alive outside the repo and
write through after the check) refuse the write, naming the rel. A missing component
passes: git creates what it needs itself. The guard creates, changes, removes and
owns nothing; it reads only.

Each root git write whose reflog lands below the turn's own parts walks its log path
first and refuses: `commitFileOnBranch`'s card-branch update-ref, `addWorktree`'s
branch create, `removeWorktree`'s branch delete (best effort: skipped and logged),
`landPostReleaseCommand`'s landing branch create and cleanup delete,
`serverFastForward`'s branch create, force move and ff-merge (`.git/logs/HEAD`
included — the sticky `logs` parent allows the create while the file is absent), and
the git endpoint's receive-pack dispatch (a planted path answers the push with a
refusal, never an append).

### The limit, stated openly

The walk is check-then-use. A process of the turn uid that runs at the same moment
can still swap the path between the check and the write, and this guard cannot close
that race. The follow-up card owns the structural fix (running those writes as the
project turn uid, so a plant redirects only writes the turn could make itself; the
explored design is saved at `refs/ott-saved/OTTR-1571-uid` on this repository).

### Tests

- The guard walk: absent chains, regular files and directories pass; symlinks at
  the leaf and mid-chain, dangling symlinks, FIFOs, hard-linked leaves and rels
  outside the gitdir refuse, naming the rel.
- Each guarded write: a planted symlink at the branch's reflog makes
  `commitFileOnBranch`, `createWorktree` and `removeWorktree` report the refusal
  while the victim file outside the repo keeps its bytes and its owner;
  `serverFastForward`'s ff path refuses a planted `.git/logs/HEAD`; the landing
  refuses a planted landing-branch reflog (release.test.ts); the receive-pack
  answers a planted push with 403 (gitHttp.test.ts).
- The tracking reflog and the worktree-log plants stay untouched by the board's
  flows (the fetch staging and the hardened writers never write those reflogs; the
  card worktree's HEAD moves run sealed on the stub, whose reflogs die with it).
- The turn's flows stay as at base: stash push/list/pop/drop, `git checkout -b` and
  `git commit` run green in a plain repo.
- `bun run check` exits 0 and the focused suites exit 0. The root-gated tests skip
  on the work runner; the operator runs them as root.

### Non-goals

- No layout or mode change, no uid switch, no env change, no worktree-directory
  helper: the explored design is its own card (saved at
  `refs/ott-saved/OTTR-1571-uid`).
- No repair of turn-owned plants: the refusal names the path; the board changes
  nothing.
- No config change, no prompt change, no schema change.

### Risks

- The check-then-use race above: a same-uid turn toggling the path between the walk
  and the write wins. Accepted for v0.6.0 with the limit stated here and in the
  guard's doc comment; the follow-up card closes it structurally.
- A planted path fails the guarded write until the plant is removed; the plant is
  turn state and the board changes nothing.

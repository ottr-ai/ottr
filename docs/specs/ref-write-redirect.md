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

## Chosen design

Two mechanisms, both in src/worktree.ts:

1. **Hardened server ref writers** (`writeServerRef`, `deleteServerRef`). They resolve
   every path component below the gitdir through pinned per-component opens
   (`/proc/self/fd/<fd>/<name>` with `O_PATH|O_NOFOLLOW|O_DIRECTORY`, the pattern
   turnUid.ts uses). A symlink at any component fails the write with an error naming
   the ref (fail closed). The write creates `<leaf>.lock` with
   `O_CREAT|O_EXCL|O_NOFOLLOW`, writes one `<sha>\n` line, and renames it onto the
   leaf, which atomically replaces whatever shape sits there. A delete unlinks the
   leaf. A lock at the leaf refuses the write with git's own wording
   (`cannot lock ref …`), the same refusal git's own update produced. The lock is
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
   `refs/ottr/pr/<n>` chain and keeps its destination. The recordLandedPush,
   pushBranch and deleteRemoteBranch writes go through the hardened writers instead of
   `git update-ref`.

Guarantee: no board ref write traverses a planted component. A planted alias in the
tracking chain fails the write loudly. A hostile staging namespace is quarantined and
rebuilt, then the fetch proceeds.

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
- `deleteRemoteBranch`'s tracking delete stays best-effort, like today: the remote
  branch delete is the card-end fact, and callers log the returned error text without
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
5. `fetchPrHead` with a planted symref at `refs/ottr/pr/<n>`: main is untouched.
6. `bun test src/worktree.test.ts src/gitHttp.test.ts` exits 0 and `bun run check`
   exits 0.
7. docs/specs/main-checkout-guard.md names the new invariant instead of the narrower
   OTTR-1545 sentence.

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
  ref wins over a packed one).
- The quarantine rename moves a hostile directory atomically; its contents stay until
  an operator or a sweep removes them.

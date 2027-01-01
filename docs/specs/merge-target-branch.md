# Merge target branch (OTTR-375)

## Problem

The board's integration target is whatever `resolveTarget` derives from the
main checkout: the upstream of the branch the checkout currently has checked
out, else that branch. The target is therefore state the repo's clone happens
to hold, not a decision the project made. A main checkout parked on another
branch silently re-points every merge, every worktree base, the merge-hold
gate and the release flow at that branch. There is no way to say "this project
merges into `develop`".

## Behavior

1. Project settings gain `targetBranch: string | null` (default `null`). The
   setting lives in the per-project settings JSON in `tasks.db` (server-only
   state), validated per key by `SETTINGS_SHAPES` like `originUrl`. No schema
   migration: `parseSetting` reads a JSON object per key.
2. Every server-side resolution of a project's integration target passes
   `settings.targetBranch` as the fourth `resolveTarget` argument and
   `settings.originDefaultBranch` as the fifth: boot
   discovery and `refreshRemote` (both set `e.target`), the release GET/POST
   routes, the arch-review route (which also passes the pinned origin URL, so
   a configured branch the clone never fetched still resolves), the task
   view's late-commits anchor, the read_project_tree archive route, and both
   `turn.ts` call sites (release publish
   and the per-turn worktree/target resolution). A settings save that changes
   `targetBranch` refreshes `e.target` at once through `refreshRemote`; a save
   that does not touch it leaves the target alone.
3. Resolution ladder for `targetBranch === null` (the default), OTTR-1572:
   - the server-captured default branch (`originDefaultBranch` in settings)
     names the repo's default branch: target = `origin/<default>`, canonical
     form. The server captures it where it pins the origin URL (boot, project
     add, the git init endpoint) with `git ls-remote --symref <pinned origin
     URL> HEAD`, and captures again only while the setting is null — never
     refreshed while the board runs, like the origin URL pin. At boot the
     captures of all projects run together under one shared 5-second limit
     (OTTR-1581): a project whose origin does not answer stays without a
     capture, and the next boot asks again. The captured name must be a
     usable bare branch name: beside the refspec and `origin/` refusals, the
     shape check refuses a rev-parse or reflog token (`@{…}`), a bare `@`,
     and the board's own `ott/` namespace (OTTR-1581). A stored capture that
     fails this check counts as not captured, and the resolver uses the
     fallback rung below. The capture
     names the stored pin when one stands; the fresh `git remote get-url
     origin` read only fills the null-pin store leg, so a planted
     `remote.origin.url` rewrite (invisible to `checkPinnedRemote` against
     itself) never reaches the capture (security review on OTTR-1572). The
     symref read
     stays out of the ladder while a capture exists: `refs/remotes/origin/HEAD`
     is a loose symref in the turn-owned `.git/refs/remotes`, and a turn can
     re-point it at any origin branch (verified probe at OTTR-1559) and so
     choose the merge target, the merge turn's rebase base, and
     `serverFastForward`'s write and push.
   - no capture (no origin, a failed capture at pin time): the pre-OTTR-1572
     ladder — `git symbolic-ref refs/remotes/origin/HEAD`, else today's
     derivation: the canonical `origin/<short>` for an origin upstream of the
     checked-out branch, else the upstream as registered, else the checked-out
     branch. The plantable read is the documented residual and closes at the
     next boot whose capture succeeds.
   The fetch behavior is unchanged for every outcome either rung produces.
   When the capture wins, the fetch refreshes `refs/heads/<default>` through
   the pinned origin URL with the same refspec shape as an origin upstream —
   not the checked-out branch's upstream, which may name another branch.
4. `targetBranch` set: target = `origin/<targetBranch>` unconditionally; the
   main checkout's checked-out branch and its upstream stay irrelevant. Fetch
   refreshes `refs/heads/<targetBranch>` through the pinned origin URL, with
   the same no-pin / refused-pin / failed-fetch warning behavior as an origin
   upstream. A target that does not resolve fails loudly (`cannot resolve
   origin/<branch>`), never falls back to the checked-out branch.
5. The merge prompt names the target branch, not a literal `main`:
   `mergePrompt` derives the branch from the target
   (`origin/<branch>` → `<branch>`, else the target as is). For every project
   whose target is `origin/main` the prompt text is byte-identical to before.
6. The settings API accepts the key through `parseSettingsPatch`: a trimmed
   string, at most 200 characters, no control characters, no whitespace, no
   leading `-`, no `..` segment, not `origin/…` — a bare branch name; empty
   string stores `null`. The UI shows a "Target branch" row in the project's
   Worktrees card; empty = the repo's default branch.

## Non-goals

- No change to `serverMergePush`, `mergeHoldMismatch`, the release flow or
  the supervisor: they already consume the resolved target string.
- No refresh of a stale default-branch capture (or a stale `origin/HEAD` on
  the fallback rung): after a rename of the default branch on origin, the
  board keeps the old name with a warning until the operator sets the target
  branch in the project settings (OTTR-1581). No `git remote set-head`
  refresh.
- No operator path for the capture: `originDefaultBranch` is server-captured
  only, and the settings API accepts no patch for it.
- No per-task target override.

## Acceptance

- A project with `targetBranch: "develop"` resolves `origin/develop`, bases
  new worktrees on it, fetches it through the pinned origin, and fails loudly
  when `origin/develop` is absent.
- A default project (setting `null`) with a captured default branch resolves
  `origin/<default>` even when the main checkout sits on another branch or its
   `refs/remotes/origin/HEAD` symref is planted at another origin branch
   (`src/worktree.test.ts`); a clone without a capture keeps the old
   `origin/HEAD` and upstream derivation, including the solo (no origin) case.
   A capture that names a branch the origin lacks keeps the old name with a
   warning until the operator sets the target branch in the project settings
   (OTTR-1581).
- Boot, project add and the git init endpoint capture the default branch over
  the pinned origin URL while the setting is null; a refused pin or an
  unreachable origin keeps null (the fallback rung), and the next boot tries
  again. At boot the captures run together under one shared 5-second limit,
  and a stored name that fails the shape check counts as not captured
  (`src/worktree.test.ts`).
- The settings API rejects bad branch names with 400; empty string clears to
  `null`.
- `bun run check` and `bun test` pass from the worktree root.

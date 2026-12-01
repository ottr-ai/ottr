# Release worktree ownership

## Problem

A project's release command runs as the server's uid (root on the deployed
host) in the release card's worktree. That worktree belongs to the project's
turn uid (mode 700), because the review's work turn ran in it. Git refuses a
repository whose owner differs from the effective uid:

- velvarr VELV-315, release v0.46.0, 2026-12-01: `$ node scripts/release.mjs
  --ottr` printed `release: git rev-parse --show-toplevel failed: fatal:
  detected dubious ownership in repository at
  '/workspace/velvarr/.worktrees/VELV-315'`, and the card parked with
  `Release failed: release command exited with code 1: git config --global
  --add safe.directory /workspace/velvarr/.worktrees/VELV-315`.
- The board's own preflight in `runReleaseCommand` passes, because the board's
  git carries `safe.directory=*` pins (`GIT_CONFIG_PINS`, `src/worktree.ts`).
  The fault appears only inside the project's command.
- The command's env comes from `releaseEnv` (`src/release.ts`), which holds
  only `RELEASE_ENV_BASE` (PATH, HOME, LANG, TERM, the safe PG names) plus the
  operator's `releaseEnv` allowlist. `GIT_CONFIG_GLOBAL` is not in it, so the
  command's git reads `/root/.gitconfig`, which holds no `safe.directory`
  entry. The operator repaired this one release by hand.

Git (2.35.2 and later) checks the gitfile, the worktree and the gitdir of a
repository and refuses when any is foreign (`ensure_valid_ownership`,
git `setup.c`). `safe.directory` is read from protected config only: system,
global and command-line config. The `GIT_CONFIG_KEY_n`/`GIT_CONFIG_VALUE_n`
env pair with `GIT_CONFIG_COUNT` rides command-line config, so it outranks
every config file and carries no credential by itself.

## Decision

The release command's env pins `safe.directory` for exactly two paths: the
worktree the command runs in and the main checkout. `releaseEnv` gains
`repoPaths` and sets `GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_0/1` and
`GIT_CONFIG_VALUE_0/1` after the repo-relocating strip. The paths are derived
from the release's own arguments (resolved), never from a server env value or
a setting value. No other trust is granted; there is no `safe.directory=*`
anywhere in this change, and no file under the root home is written.

The pins are set after the allowlist merge and after
`stripRepoRelocatingEnv`, so an allowlisted `GIT_CONFIG_COUNT` or
`GIT_CONFIG_KEY_n` name cannot shadow them: the board's pins win those names.
An operator who allowlists those names to inject own config entries gets the
board's pins instead; the spec lists this as a known limit.

The release preflight (`runReleaseCommand`) runs one git call,
`git rev-parse --show-toplevel`, in the worktree, with the command's exact
env (the same `releaseEnv` result, pins included) and the command's uid (the
spawn inherits the server's uid, like the command). When that call fails, the
release stops before the command starts, and the error names the preflight
and carries git's own stderr, so an env fault surfaces with a clear reason
instead of inside the operator's command output.

## Alternatives considered

- Give the worktree to root for the command's run and give it back after
  (chown or chmod around `spawnRelease`). Rejected: the server would write
  the ownership of a turn-uid-owned tree mid-flight; a crash between the two
  steps leaves a root-owned mode-700 worktree that the next work turn cannot
  enter; the turn uid can swap paths under a walking root (the soundness rule
  in `src/turnUid.ts`); and the post-release command gains nothing, because
  its scratch worktree is already server-created.
- Run the command as the turn uid with the push credentials it needs.
  Rejected: the release command pushes the tag with the server's credentials
  (the release token, the pinned-origin auth, the root home git config).
  Moving them into the turn uid's reach widens the plant surface that
  OTTR-1162 narrowed; the post-release command writes a server-created
  scratch and would break the other way.
- Append one `safe.directory` entry per path to `/root/.gitconfig`. Rejected:
  it mutates shared machine state outside the board, races across projects,
  and the card's non-goals forbid the global form; the env pins carry the
  same trust with no machine state.

## Effect on the narrowed env rule (OTTR-1162)

The narrowed env rule keeps: the env still copies only `RELEASE_ENV_BASE`,
the allowlist names and the release facts, and still strips the
repo-relocating vars. The change adds five derived env values (a count and
two key/value pairs) built from the release's own paths, plus one derived
count. No secret, no setting value and no other server env var reaches the
command; the exact-env test stays and now names the five pin names too.

## Post-release command

`runPostReleaseCommand` spawns in its own scratch worktree, which the server
created under the server's temp dir, so every path git checks is
server-owned and the fault class cannot occur there as it stands. It still
gets the same treatment, because it uses the same env: `repoPaths` holds its
scratch and the main checkout, so the pins are already correct if the temp
dir ever lands on a foreign-owned path. It also gains the `allowEnv` name
list (`settings.releaseEnv`), which mirrors the release command's env inputs
and lets a test forward git's own forced-foreign hook
(`GIT_TEST_ASSUME_DIFFERENT_OWNER`) to the child. The post-release command
keeps no preflight of its own: its worktree is server-created, so it has no
foreign-owned-worktree fault to catch.

## Test plan

1. `releaseEnv` pins unit test: with `repoPaths`, the env holds
   `GIT_CONFIG_COUNT=2` and the two `safe.directory` key/value pairs with the
   resolved paths; without `repoPaths`, none of the names appear.
2. Release command, git's forced-foreign hook (runs on every runner): a solo
   repo, a release worktree, a command that runs `git rev-parse
   --show-toplevel` and `git tag`, `GIT_TEST_ASSUME_DIFFERENT_OWNER=1`
   forwarded through the allowlist; the run publishes. Before the pins the
   command's git refuses the worktree.
3. Release command, real second uid (root-gated, same guard as the
   OTTR-1353 tests): the worktree chowned to uid 65534, the command runs
   `git rev-parse --show-toplevel` and `git tag` as root through
   `runReleaseCommand`, and the run publishes. Skips with a warning on
   non-root runners; the forced-foreign test carries the same path there.
4. Post-release command, git's forced-foreign hook (runs on every runner):
   the command runs `git rev-parse --show-toplevel` in the scratch worktree
   and the run returns no changed files. Before the pins the command's git
   refuses the scratch.
5. Preflight: a `git` stub first on PATH answers `rev-parse --show-toplevel`
   with the dubious-ownership refusal and execs the real git for every other
   call (the board's own git spawns resolve git by absolute path, so they are
   unaffected). The release refuses with the preflight reason, and the
   command script never runs.
6. Exact env test: the command's env keys stay exactly the base, the
   allowlist names, the release facts and the five pin names.

## Acceptance checks

- The three acceptance tests of the card: the second-uid release-command run
  exits 0, the same for the post-release command (its forced-foreign form,
  since its scratch is server-created and cannot be foreign), and the command
  still gets no other server env var.
- Gates: `bun run check`, `bun test`.

## Risks

- An operator allowlist that names `GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_n` or
  `GIT_CONFIG_VALUE_n` is overwritten by the board's pins. Git accepts the
  names, so the settings route cannot reject them today; the pins win, and
  the operator's entries are ignored.
- `resolve` on the two paths must match git's own view (symlinks resolved on
  both sides: git compares the entry's `real_pathdup` with the worktree's
  `real_pathdup`), so a path that only exists after a later mount change
  would need a restart of the release run; the preflight turns that into a
  clear refusal.

## Non-goals

- No `safe.directory=*` in any root home config or board config.
- No chown of the worktree, no uid change for the command, no credential
  move.
- No preflight for the post-release command.
- No changes to `src/prompts.ts`.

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
worktree the command runs in and the main checkout. `safe.directory` is
multivalued and read across config scopes, so the pins replace the
accumulated list instead of adding to it: the first entry carries an empty
value (git treats an empty `safe.directory` as safe nowhere), and the two
resolved paths follow it. `releaseEnv` gains `repoPaths` and sets
`GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_0/1/2` and `GIT_CONFIG_VALUE_0/1/2`
after the repo-relocating strip. The paths are derived from the release's
own arguments (resolved), never from a server env value or a setting value.
No other trust is granted; there is no `safe.directory=*` anywhere in this
change, and no file under the root home is written.

The empty reset entry rides command-line config, which git reads after
system, global and local config, so entries there (a planted root
`.gitconfig` included) cannot widen the trust. `GIT_CONFIG_PARAMETERS`, the
environment config channel whose entries the reset cannot clear, is deleted
from the command env unconditionally; an allowlisted name cannot bring it
back.

The pins are set after the allowlist merge and after
`stripRepoRelocatingEnv`, so an allowlisted `GIT_CONFIG_COUNT` or
`GIT_CONFIG_KEY_n` name cannot shadow them: the board's pins win those names,
and an allowlisted name with an index at or above the board's count reads no
entry. An operator who allowlists those names to inject own config entries
gets the board's pins instead; the spec lists this as a known limit.

The release preflight (`runReleaseCommand`) runs one git call,
`git rev-parse --show-toplevel`, in the worktree, with the command's exact
env (the same `releaseEnv` result, pins included) and the command's uid (the
spawn inherits the server's uid, like the command). When that call fails, the
release stops before the command starts, and the error names the preflight
and carries git's own stderr, redacted like every other output path, so an
env fault surfaces with a clear reason instead of inside the operator's
command output.

The pins trust the worktree, and the worktree's git admin entry
(`<main>/.git/worktrees/<name>`) lives in a directory the turn uid owns; git
takes the repository's config, hooks and remote URLs from the `commondir`
file inside it. Before any git call reads the worktree, `runReleaseCommand`
therefore checks that git will open exactly the board's own entry
(`pointerIs`, `adminEntryProblem`).

The bug class, found four times by the merge turn's security review: the
board interprets a pointer value with its own rules, while git reads the same
bytes its own way. Any difference lets the planted state choose the
repository git opens, and then that repository's hooks and config run as the
server uid. The four instances, each reproduced with git 2.47.3 and a decoy
repository's hook or fsmonitor script:

1. A trimmed `commondir` (git keeps a leading space as part of the path): a
   planted ` ../..` plus a planted ` ..` link under the entry.
2. A whitespace-tolerant gitfile regex (`gitdir:  <path>` with two spaces
   reads as a path relative to the worktree for git).
3. A lexical `resolve` of the gitfile value (git walks `..` through the file
   system): `<main>/.git/worktrees/x/../<name>` with `x` a link.
4. An absolute `commondir` resolved by the board in its own process context
   (`/proc/self/cwd/<rel>` names the server's directory for the board and the
   worktree for git).

Fixing each instance left the next one open, so the design removes the
interpretation instead of improving it:

- No parsing. The `.git` gitfile must hold exactly `gitdir: ` plus the admin
  entry path the board derives from the project path (on Windows also the
  forward-slash spelling git writes). `commondir` must hold exactly `../..`,
  the only value git writes. Both are regular files (not links) compared byte
  for byte against the board's own string, with only the trailing CR and LF
  stripped as git does, so nothing about the value is interpreted and a path
  with spaces or non-ASCII characters passes unchanged. An absolute
  `commondir` is refused even when it names the board's repository, and so is
  a relative gitfile value (git 2.47 never writes either; the latter needs
  `worktree.useRelativePaths`).
- Check the physical identity, not the spelling: the entry must be a real
  directory (not a link) whose real path is
  `<real common dir>/worktrees/<name>`, so no link on the way can move what
  git opens, and from that entry `../..` is the real common dir by
  construction; no `config.worktree` may exist.

A failed check refuses the release with the reason named. The common
`.git/config` and `.git/hooks` are root-owned in the protected layout, so the
admin entry is the only turn-writable place that picks the repository's
config. Forcing `GIT_COMMON_DIR` or `GIT_DIR` in the command's env is
rejected: OTTR-1162 strips them because release scripts name their repos with
path arguments.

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
repo-relocating vars. The change adds seven derived env values (a count, the
reset entry and the two key/value pairs) built from the release's own paths,
and deletes one name (`GIT_CONFIG_PARAMETERS`) from the command env. No
secret, no setting value and no other server env var reaches the command;
the exact-env test stays and now names the seven pin names too.

## Post-release command

`runPostReleaseCommand` spawns in its own scratch worktree, which the server
created under the server's temp dir, so every path git checks is
server-owned and the fault class cannot occur there as it stands. It still
gets the same treatment, because it uses the same env: `repoPaths` holds its
scratch and the main checkout, so the pins are already correct if the temp
dir ever lands on a foreign-owned path. It also gains the `allowEnv` name
list (`settings.releaseEnv`), which mirrors the release command's env inputs
and lets a test forward git's own forced-foreign hook
(`GIT_TEST_ASSUME_DIFFERENT_OWNER`) to the child. The allowlist carries
credentials, so the command's log lines and thrown errors go through the
same redaction as the release command's output. The post-release command
keeps no preflight of its own: its worktree is server-created, so it has no
foreign-owned-worktree fault to catch.

## Test plan

1. `releaseEnv` pins unit test: with `repoPaths`, the env holds
   `GIT_CONFIG_COUNT=3`, the empty reset entry (`safe.directory` with an
   empty value) and the two `safe.directory` key/value pairs with the
   resolved paths; `GIT_CONFIG_PARAMETERS` never appears, allowlisted or
   not; without `repoPaths`, none of the pin names appear.
2. Trust-limit test (runs on every runner): a solo repo and worktree, an
   unrelated repository, a global config that names the unrelated
   repository, `GIT_CONFIG_PARAMETERS` set to `'safe.directory=*'`, and
   git's forced-foreign hook; a command that probes the worktree and then
   the unrelated repository. The worktree probe succeeds (the pins hold),
   the unrelated probe fails the release with the unrelated repository
   named, and no tag lands.
3. Release command, git's forced-foreign hook (runs on every runner): a solo
   repo, a release worktree, a command that runs `git rev-parse
   --show-toplevel` and `git tag`, `GIT_TEST_ASSUME_DIFFERENT_OWNER=1`
   forwarded through the allowlist; the run publishes. Before the pins the
   command's git refuses the worktree.
4. Release command, real second uid (root-gated, same guard as the
   OTTR-1353 tests): the worktree chowned to uid 65534, the command runs
   `git rev-parse --show-toplevel` and `git tag` as root through
   `runReleaseCommand`, and the run publishes. Skips with a warning on
   non-root runners; the forced-foreign test carries the same path there.
5. Post-release command, git's forced-foreign hook (runs on every runner):
   the command runs `git rev-parse --show-toplevel` in the scratch worktree
   and the run returns no changed files. Before the pins the command's git
   refuses the scratch.
6. Preflight: a `git` stub first on PATH answers `rev-parse --show-toplevel`
   with the dubious-ownership refusal and execs the real git for every other
   call (the board's own git spawns resolve git by absolute path, so they are
   unaffected). The release refuses with the preflight reason, and the
   command script never runs.
7. Exact env test: the command's env keys stay exactly the base, the
   allowlist names, the release facts and the seven pin names.
8. Post-release redaction test: with `GH_TOKEN` allowlisted, a command that
   prints it and fails leaves only `gh=[REDACTED]` in the log lines and in
   the thrown error.
9. Planted admin entry (runs on every runner), all with real git: a decoy
   bare clone named by a planted `commondir`, with a
   `hooks/reference-transaction` script that touches a marker; the command
   runs `git tag`. The release is refused before the command starts and the
   marker stays absent. Before the check, the hook ran as the command's uid.
   A per-worktree `config.worktree` file and a symlinked `commondir` are
   refused the same way. The parser-differential exploits each have a test
   with the hook marker (leading-space `commondir` plus a planted ` ..`
   link; a gitfile `.../worktrees/x/../<name>` through a link), plus a
   byte-order-mark case, a two-space `.git` gitfile case, loops over the
   non-canonical spellings of the gitfile path (trailing slash, `//`, `.`)
   and of `commondir` (`../../`, `../.`, `..//..`, a trailing slash, a `..`
   segment, a `/proc/self/cwd` path), an absolute `commondir` that names the
   board's repository (refused), a linked `worktrees` directory, and a guard
   that a project directory with spaces and non-ASCII characters still
   releases.

## Acceptance checks

- The three acceptance tests of the card: the second-uid release-command run
  exits 0, the same for the post-release command (its forced-foreign form,
  since its scratch is server-created and cannot be foreign), and the command
  still gets no other server env var.
- The trust limit holds: the command's git accepts nothing beyond the two
  pinned paths even when ambient config carries entries for another
  repository.
- Gates: `bun run check`, `bun test`.

## Risks

- An operator allowlist that names `GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_n` or
  `GIT_CONFIG_VALUE_n` is overwritten by the board's pins (and any entry at
  or above the board's count is inert). Git accepts the names, so the
  settings route cannot reject them today; the pins win, and the operator's
  entries are ignored. `GIT_CONFIG_PARAMETERS` is dropped even when
  allowlisted.
- `resolve` on the two paths must match git's own view (symlinks resolved on
  both sides: git compares the entry's `real_pathdup` with the worktree's
  `real_pathdup`), so a path that only exists after a later mount change
  would need a restart of the release run; the preflight turns that into a
  clear refusal.
- The empty reset entry also removes a legitimately configured global
  `safe.directory` for the pinned repositories themselves. That is the
  intent (exactly two paths), and the release card's log names the pins
  through the preflight if a path goes wrong.
- The admin-entry check runs before the command starts, so it stops a
  `commondir` planted by any earlier turn (the release card's own review turn
  included). A same-uid process that rewrites `commondir` or swaps the admin
  entry while the command runs is not stopped: the entry's parent directory
  is turn-uid-writable and `GIT_COMMON_DIR` cannot be forced. The
  post-release scratch entry starts root-owned (created by the server's git)
  but sits in the same directory. Card OTTR-1407 owns the seal for the whole
  run of both commands.
- Two weaker primitives came out of the review of the admin entry; neither
  gives controlled content or a privilege gain, and neither is new in this
  change, but the pins make both reachable to the command's git, so card
  OTTR-1407's seal should cover them: a symlink planted at an admin-entry
  file such as `index` or `logs/HEAD` is followed on write by git running as
  the server uid (index-shaped content only), and `git update-index
  --skip-worktree` on an entry's own `index` hides a tracked-file edit from
  the board's clean-tree check (`statusRows`, unchanged by this change).

## Non-goals

- No `safe.directory=*` in any root home config or board config.
- No chown of the worktree, no uid change for the command, no credential
  move.
- No preflight for the post-release command.
- No changes to `src/prompts.ts`.

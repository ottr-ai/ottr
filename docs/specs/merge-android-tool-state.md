# Android tool state in a protected merge HOME

## Behavior

A root Linux board gives each isolated merge run three writable tool directories.
The protected HOME holds fixed links to these paths:

| HOME path | Per-run state path | Use |
| --- | --- | --- |
| `android-sdk` | `android-sdk` | Android SDK packages and licenses |
| `.android` | `android` | Android user state |
| `.gradle` | `gradle` | Gradle wrapper distributions, caches, locks, and daemon state |

Each target lives under the run's existing server-local state directory.
The project uid owns each target with mode `0700`.
The board owns HOME, the link parents, and the trusted agent configuration.
The project uid cannot replace the fixed links or change the trusted configuration.

The merge environment sets `ANDROID_HOME` and `ANDROID_SDK_ROOT` to `$HOME/android-sdk`.
It sets `ANDROID_USER_HOME` to `$HOME/.android` and `ANDROID_SDK_HOME` to `$HOME` for older Android tools.
It sets `GRADLE_USER_HOME` to `$HOME/.gradle`.
These values replace inherited paths, including values from an explicit environment object.

The unchanged command `ANDROID_HOME="$HOME/android-sdk"; mkdir -p "$ANDROID_HOME/licenses"` succeeds as the project uid.
Gradle can create wrapper, cache, lock, native, and daemon state through its user-home path.
The run retains its existing cache and scratch behavior for other tools.

## Boundaries and errors

Tool state starts empty for each run.
The board copies no SDK, Gradle configuration, provider credentials, or secrets from a worker or board home.
Tool state does not become an agent configuration source.
`trustedMergeSource()` retains all ownership, permission, parent, and symlink checks.
A failed directory or link preparation prevents the child process from starting.
The existing run release removes the state targets and protected view after the child ends.
The existing run markers protect these paths from a sweep during a live run.

## Assumptions

- Existing merge preparation runs as root before it starts the project uid.
- Android gates use the documented `$HOME/android-sdk` path.
- Gradle uses `GRADLE_USER_HOME` or its `$HOME/.gradle` default.
- Tool state can contain tool-specific executable files, but it supplies no agent configuration.
- The integration test uses synthetic files and never reads or prints real credentials.
- A root Linux runner can prove the different-uid permission boundary.
- A non-root runner can prove tool writes through the real merge environment, but cannot prove root ownership denial.

## Acceptance checks

- Add a test through `startRun()` with a real child process and the prepared merge environment.
- Execute the unchanged Android license command as the nonzero project uid.
- Create Gradle wrapper, cache, lock, native, and daemon state through the prepared environment.
- On a root Linux runner, assert a different child uid and deny writes, chmod, and link replacement at protected paths.
- Retain coverage for escaping configuration links and worker-owned configuration sources.
- Assert the tool links resolve only inside the per-run state directory.
- Assert later runs receive fresh tool state and run release removes each target.
- Test flat and pinned trusted configuration, explicit inherited tool paths, and a private daemon umask.
- Run `bun install --frozen-lockfile`, focused tests, `bun run check`, and the full `bun test` gate.

## Non-goals

- No writable HOME or writable agent configuration.
- No change to `trustedMergeSource()` or the dangling-link work in OTTR-1355.
- No Clipshelf file, Gradle version, lint gate, or CLIP-177 dependency change.
- No shared SDK cache, downloaded tool distribution, new dependency, schema, prompt, or visible UI change.
- No change to worker, microVM, non-root board, or other local agent routes.

## Verification record

The work turn verified implementation commit `abb4659cc8` on 2026-11-28.
The saved task transcript records these commands and results.

| Command | Exit | Result |
| --- | --- | --- |
| `bun install --frozen-lockfile` | 0 | 342 packages installed |
| `bun test src/mergeTurnUid.test.ts src/mergeTurnUid.security.test.ts` | 0 | 22 passed, 2 skipped, 0 failed |
| `bun run check` | 0 | Type checks, lint, boot smoke, and project guards passed |
| `TMPDIR=/turn-homes/ottr/home/.tmp-OTTR-1356-NVhjAw timeout -k 60 1800 bun test` | 0 | 8813 passed, 35 skipped, 0 failed across 207 files |

### Verification limits

- Two focused tests require root and did not run. The runner uses the project uid and cannot change uid.
- The skipped test `[root-only] different uid writes Android/Gradle state but cannot change trusted config or tool links` contains the different-uid assertions.
  This run does not prove the different-uid denial boundary.
- No real Gradle process ran. The equivalent integration test uses `startRun()` and a real child process.
  It writes synthetic wrapper, cache, lock, native, and daemon state under `GRADLE_USER_HOME` and `$HOME/.gradle`.
- `agent-data-sync` skipped because `/workspace/agent-data` was absent.
- The work-turn rules exclude mutation tests.
- The tests use synthetic files and do not copy real credentials into the evidence.

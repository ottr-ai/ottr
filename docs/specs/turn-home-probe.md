# Turn-home probe

## Behavior

The classic worker probes each project turn home before it starts omp.
The probe runs after HOME, Git identity, and workspace setup, as the turn uid and gid.
It uses the final turn environment and cwd for pinned and unpinned homes.

The probe performs only these checks:

1. Create and delete one exclusive temporary file inside `PI_CODING_AGENT_DIR/blobs`.
   If that variable is absent, use `$HOME/.omp/agent/blobs`.
2. Run one `git var GIT_AUTHOR_IDENT` process.
   Use Git Trace2's `core.excludesFile` parameter events to read the effective setting from that same process.
   Read the configured ignore file, when set.
   An empty setting disables this read, as Git defines.
   Resolve home-relative and cwd-relative paths before the read.
   Report Git config access errors, including warnings from a successful Git process.

Assumptions: the worker already creates the blobs directory and supplies a project Git identity.
The real repository produced 1619 bytes and eight Trace2 events during this task.
The probe must not print Git identities, config values other than fault paths, or credentials.

## Boundaries and errors

`probeTurnHome(cwd, env, ids)` returns an array of fault lines.
Each line names the check, the exact path, and the filesystem errno.
Quote paths so a path cannot insert another diagnostic line.
The probe checks both paths even when the first check fails.
A healthy home returns no lines and retains no probe file.

The probe does not repair modes, create missing directories, or alter Git configuration.
Filesystem faults, including `EACCES`, `ENOENT`, `ENOTDIR`, and `EROFS`, refuse the start.
A Git failure without a filesystem errno reports its exit status instead of an invented errno.
A child startup failure also refuses the start.

On a probe fault, the worker sends the existing failure sentinel with exit code 1 and all fault lines.
It releases its layer-copy use marker and never starts omp.
The sentinel avoids the 300-character limit on HTTP dispatch errors.
Existing turn failure handling records the reason on the card.

## Acceptance checks

- A healthy home passes through real filesystem and Git calls and leaves no temporary probe file.
- An invalid blobs path reports its exact path and `ENOTDIR`.
- A dangling configured ignore file reports its exact path and `ENOENT`.
- The test comment records why ENOTDIR and dangling symlinks remain valid under root.
- Tests cover Git config access faults, relative ignore paths, and both faults in one result.
- A real worker request refuses a faulty home before the omp marker appears.
- Tests cover pinned and unpinned requests and preserve complete diagnostics through the worker client.
- A fixed-seed property checks pathname handling through the real Git reader.
- `bun run check` and `bun test --timeout=20000` pass.

## Non-goals

No new checks, dependencies, retries, repairs, schema changes, prompt changes, or UI changes.
The server-local merge and microVM bootstrap paths stay unchanged.

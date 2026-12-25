# Read-only snapshot of another project's tree (OTTR-1480)

## Why

Each project uid owns only its own checkout. A card that must read another
project's committed files parks on EACCES: AGEN-159 needed alate's
`lib/bundles.mjs` and its imports, ASSF-37 needed agent-data's
`projects/asset-forge/AGENTS.md`, and AGEN-261 needed the report of AGEN-262.
In each case, the operator exported a `git archive` to `/tmp` in the worker by
hand. The board can read every registered checkout, so the board makes the
export.

## Behavior

The tracker tool `read_project_tree { project, ref? }` is registered for every
run kind that carries the board coordinates.

- `project`: a project name on this board. The name must match `PROJECT_NAME`
  (`src/sandboxRun.ts`).
- `ref`: `main` (default) or a commit sha (7 to 64 hex characters).
  - `main` resolves to the project's integration target through
    `resolveTarget` (the `targetBranch` setting, else the server-captured
    default branch, else `origin/HEAD`, else the upstream ladder), without a
    fetch.
  - A sha resolves through a sealed `git rev-parse --verify <sha>^{commit}`. An
    ambiguous or unknown sha fails.

The tool POSTs `/api/projects/<project>/tree` with `{ ref }`. The board answers
with the bytes of `git archive --format=tar <sha>` and the header
`x-ottr-commit: <sha>`. The tool extracts the tar under
`$TMPDIR/ottr-project-tree/<project>-<sha>/` and returns the path, the sha, and
the ref.

- Committed files only: the board archives a commit. Uncommitted, ignored and
  untracked files of the checkout never reach the snapshot.
- Read-only for the turn uid: after the extraction, every file loses its write
  bits, and every directory gets mode 0555. A write, a create, a rename, and a
  delete inside the snapshot fail with EACCES for a non-root uid.
- Removed at turn end:
  - The extension removes each snapshot that it made on `session_shutdown`.
  - The snapshot lives inside the run's scratch (`TMPDIR`). The worker and the
    local runner remove the scratch at run end. The removal (`removeTree`)
    restores the owner write bit on directories when `rm` fails with EACCES or
    EPERM. Thus a killed omp also loses its snapshot.
  - A microVM guest loses its scratch disk with the VM.
- A second call for the same project and commit returns the existing snapshot.

## Board route

`POST /api/projects/:project/tree`, body `{ ref?: string }`.

- The turns' host admits the route for the boot token and for a live VM token
  (`agentRefusal`). Other callers get the existing 401/403 answers.
- The handler requires the run's own credential: an `x-run-token` grant, else
  the VM grant of `x-board-token`. No grant: 403.
- `:project` names the target project. Any registered project is allowed
  (gate assumption, see below). An unknown project: 404. A gitless project: 409.
- The archive runs on the sealed git path (`openGitStub`, the R5-1 config
  pins, a global config of `/dev/null`, and no lazy fetch). A planted filter
  driver in the turn-writable gitdir cannot run as the server uid.
- An archive above `PROJECT_TREE_MAX_BYTES` (256 MiB) fails with 413.
- The board writes nothing. The route only reads the target's object store.

## Boundaries and errors

- The tool writes only inside the turn's own `TMPDIR`. The board writes
  nothing to another project.
- The snapshot is a copy without a `.git` directory. A change in the snapshot
  cannot reach the other project.
- The snapshot files belong to the turn uid, so the turn uid can run `chmod`
  on them. The mode bits block accidental writes, and the copy keeps writes
  away from the source.
- A failed extraction removes its partial directory and returns an error text.

## Acceptance checks

- `src/projectTree.test.ts`: an extracted snapshot holds exactly the files of
  the archived commit (no uncommitted, untracked or ignored file, and no
  later commit). Every file and directory carries no write bit, and a write
  fails with EACCES for a non-root uid. `removeTree` removes the read-only
  tree.
- `src/app.test.ts` "project tree endpoint": the route answers the commit's
  tar for `main` and for a sha, and refuses without a run grant, for an
  unknown project, and for a bad ref.
- `extension/tracker.test.ts` "read_project_tree tool": the tool extracts the
  board's tar under `TMPDIR`, the result is read-only, and the shutdown
  handler removes it.

## Gate assumptions

- Any card can read any project on the board, committed files only.
- The tool description stays in the tool definition. `src/prompts.ts` does not
  change.

## Non-goals

- No write access to another project.
- No snapshot of uncommitted work or of a branch name other than `main`.
- No allowlist of readers per project.

# Read guard of the board runs on the host

## Behavior

The work check, the review check and each retro run on the host of the board.
Their read tools must not open the server-only folders.

- `checkGuardFolders` (`src/checkGuard.ts`) is the one list of closed folders.
- The overlay `check-guard.yml` gives the list to omp as `tools.restrictedFolders`.
- omp compares each path argument as a whole with that list.
- `extension/read-guard.ts` reads the same omp setting and checks every path that a call can open:
  - each run of list parts (omp splits a list at `;`, `,` and white space),
  - each prefix before a `:` or a `?` (selector, archive member, database table, query),
  - the file that omp finds by its suffix, when a path does not exist,
  - for `glob`, each wildcard folder level that can reach a closed folder.
- The board loads each extension of these runs as `--trusted-extension`.
  When one fails to load, omp stops.

## Errors

- The setting holds no folder: the guard refuses the call.
- A path has more than 24 list parts: omp blocks the call.
- An error in the guard: omp blocks the call.

## Limits

- A worktree `bunfig.toml` or `.env` can steer the omp of these runs (card OTTR-1798).
- Internal URLs (for example `local://` and `artifact://`) are not files.
  The guard does not check them, and omp does not check them.
- Without `OTTR_SERVER_DATA_DIR`, the sessions folder is in a closed folder.
  Then a retro cannot read the raw transcript.
- The scout and the sweep on a board without workers have no guard.
  Work turns on such a board also have full host access.

## Limited API keys (OTTR-1681)

- Each check and each retro gets the overlay of `hostReadGuard` (`src/turn.ts`).
  For a card of a limited key, that overlay also closes the folders of all other projects.
  The extension reads the same setting, so it checks those folders too.
- The warnings about OTTR-1793 are still in `docs/specs/api-keys.md`, `docs/api.md` and `src/ui/settings.tsx`.
  Card OTTR-1795 removes them.

## Acceptance

- `extension/read-guard.omp.test.ts` runs the real omp with the argv of a check run:
  - every closed call gets a refusal,
  - the in-tree calls work,
  - without the guard, omp reads the closed files,
  - a guard that does not load stops omp.
- `extension/read-guard.test.ts` holds the property tests for lists.
- `src/turn.test.ts` shows that each of the three run kinds starts with the guard.

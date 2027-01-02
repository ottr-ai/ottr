# Read guard of the board runs on the host

## Behavior

The work check, the review check and each retro run on the host of the board.
They run only the tools in their tool list.
Their read tools must not open the server-only folders.

- `--tools` does not filter the MCP tools, the extension tools or `report_issue`.
- Each run with a tool list (check, review check, retro, trending scout, sweep, project
  supervisor) also gets `--only-mcp` with a name that no server has. Thus omp starts no
  MCP server.
- `extension/read-guard.ts` blocks each call of a tool that the `--tools` list of the run
  does not name. The memory tools of omp (`recall`, `retain`, `reflect`) run besides the
  list. A check run has its memory off, so it gets none. The trending scout, the sweep and
  the project supervisor do not load this guard.
- Limit: the board owner owns the MCP file, so only he can give a server the name `ottr-no-mcp`.
- `checkGuardFolders` (`src/checkGuard.ts`) is the one list of closed folders.
- The overlay `check-guard.yml` gives the list to omp as `tools.restrictedFolders`.
- omp compares each path argument as a whole with that list.
- `extension/read-guard.ts` reads the same omp setting and also checks these paths of a call:
  - each run of list parts (omp splits a list at `;`, `,` and white space),
  - each prefix before a `:` or a `?` (selector, archive member, database table, query),
  - the file that omp finds by its suffix, when a path does not exist,
  - for `glob`, each wildcard folder level that can reach a closed folder.
- The board loads each extension of these runs as `--trusted-extension`.
  When one fails to load, omp stops.

## Errors

- A tool is not in the tool list of the run: the guard blocks the call.
- The setting holds no folder: the guard refuses the call.
- A path has more than 24 list parts: omp blocks the call.
- An error in the guard: omp blocks the call.

## Open forms (card OTTR-1804)

The guard does not close all paths. At least these five forms get through it:

- A part that starts with `www.`. The guard takes it for a URL, but `grep` and `glob` open it as a
  local path. For example, `grep` reads the files of a closed folder with `www./../../<closed>/*`.
- A part that starts with `http:/` or `https://`. The guard takes it for a URL, but `grep` and
  `glob` can open it as a local path.
- A part of the form `xx:rest`. The guard takes it for an MCP resource and skips its wildcard and
  member checks, but `grep` and `glob` open it as a local path.
- A path list in a JSON string array, for example `["a","b"]`. `grep` and `glob` decode the array,
  but the guard splits the raw text.
- A quoted part with `\` in a list, for example `README.md;"..\other\*.ts"`. `grep` and `glob`
  change `\` to `/` before they open it, so they read and list a closed folder.
  omp's own gate does not refuse this form either.

A `read` of a parent folder also lists two levels.
Thus it shows the file names in a closed folder, and the guard does not refuse it.

Card OTTR-1804 replaces the principle of the guard: it allows only plain paths.
To close these forms, a plain path must have no `\` and no quotes.

## Limits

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
- The open forms also apply to these runs. Thus a card of a limited key can still reach other projects.
- The warnings in `docs/specs/api-keys.md`, `docs/api.md` and `src/ui/settings.tsx` stay until card OTTR-1804 is merged.
  Card OTTR-1795 removes them then.

## Acceptance

- `extension/read-guard.omp.test.ts` runs the real omp with the argv of a check run:
  - each closed call of the test gets a refusal,
  - the in-tree calls work,
  - without the guard, omp reads the closed files,
  - a guard that does not load stops omp.
- `extension/read-guard.test.ts` holds the property tests for lists.
- `src/turn.test.ts` shows that each of the three run kinds starts with the guard.
- `src/hostLaunch.test.ts` runs the real omp with a user-level MCP server. A check and a retro
  get no MCP tool, the server does not start, and a call outside the tool list does not run.

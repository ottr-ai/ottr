# Access of the checks and the retro

## Behavior

The work check, the review check and each retro read text that a worker wrote.
They run in the server container, beside the secrets of the board.
On a board with isolation, each of these runs works as the system user of its project.
Thus the operating system closes the files, and the board checks no path.

- Such a run can open exactly what a merge turn of the project can open
  ([merge-turn-uid.md](merge-turn-uid.md)).
- It reads its worktree and the data folder of its project: transcripts, logs and handoffs.
- It cannot open the state folder, the secret folders in the home of the board, or the data and
  the checkout of another project.
- At the boot, the board closes its state folder and the folders `.omp/agent` and `.config` of its
  home. It does not close the home itself: each merge turn runs plugins from
  `.alate/layers/<id>/.omp/plugins` in that home, so the mode `0700` breaks each merge and check.
- This step runs only with `OTTR_SERVER_DATA_DIR`. Without it, the state folder can also be the
  `.tasks` folder of a project, and the user of that project must pass through it. Such a board
  has no data boundary.
- A check and a retro get no GitHub read token.
- `startCheckRun` and the retro dispatch (`src/turn.ts`) pass `localMerge` with `readOnly`.
- `prepareLocalMerge` (`src/mergeTurnUid.ts`) then makes only the private home, the account
  entry and the scratch folder. It gives the session folder to the user.
- The login broker supplies the model access, as for a merge turn.
- omp starts in the scratch folder and gets the worktree with `--cwd`. The empty
  `bunfig.toml` is in a folder that only root can write.
- The session of a check is in `check-sessions` in the data folder of the project.

## The tool guard

`extension/tool-guard.ts` holds two rules for a run without a shell:

- The run can call only the tools of its `--tools` list. omp also offers extension tools and
  `report_issue`. The memory tools of omp (`recall`, `retain`, `reflect`) stay open.
- `read`, `grep` and `glob` open no `git://` or `ssh://` address and no other URL that can
  start a program.

The board check has a shell and no tool list, so only the second rule applies to it.
Each run with a tool list also gets `--only-mcp` with a name that no server has, so omp
starts no MCP server. When an extension of these runs does not load, omp stops.

## Accepted limits

- A board without isolation (Windows, macOS, or no root) has one user for everything. Its checks can read what its work turns can read.
- All processes of one project in the server container have the same user. So a merge turn can disturb a check of the same project.
- Files of the worktree can still change the instructions of a check (`.omp/SYSTEM.md`, rules, settings). This concerns the verdict, not the secrets. It is a card of its own.
- A check cannot open the checkouts of other projects any more.
- A new project is closed at its first turn, as for merge turns today. Until then, a run of another project can read its checkout and its data.
- A retro has no memory tools, with any backend (OTTR-1816). The board takes the lessons from its report, so nothing gets lost.

## Acceptance

- `src/turn.test.ts`, "under a root runner, a check and a retro open their project but no file
  of the board or of another project": the real dispatch and the real user switch. The root
  test gate runs it.
- `src/hostLaunch.test.ts` runs the real omp: a check reads a file of its worktree, answers,
  and writes its session into the new folder. A call outside the tool list does not run.

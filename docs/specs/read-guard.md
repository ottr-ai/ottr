# Access of the checks and the retro

## Behavior

The work check, the review check and each retro read text that a worker wrote.
They run in the server container, beside the secrets of the board.
On a board with isolation, each of these runs works as the system user of its project.
Thus the operating system closes the files, and the board checks no path.

- Such a run can open exactly what a merge turn of the project can open
  ([merge-turn-uid.md](merge-turn-uid.md)).
- It reads its worktree and the data folder of its project: transcripts, logs and handoffs.
- It cannot open the state folder, the home of the board, or the data and the checkout of
  another project.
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
- Without Hindsight, omp keeps its memory in the home. The private home of a retro ends with the run, so a retro on a board with isolation then stores no lesson.

## Acceptance

- `src/turn.test.ts`, "under a root runner, a check and a retro open their project but no file
  of the board or of another project": the real dispatch and the real user switch. The root
  test gate runs it.
- `src/hostLaunch.test.ts` runs the real omp: a check reads a file of its worktree, answers,
  and writes its session into the new folder. A call outside the tool list does not run.

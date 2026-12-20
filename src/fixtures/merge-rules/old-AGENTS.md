# AGENTS.md

## Work turn

1. Implement on the task branch. Do not run `git push` from the work turn.
2. Commit on the task branch. CI runs `git push --dry-run` in its own job.

## Merge turn

1. Rebase the task branch onto `origin/main`.
2. Re-run the gates on the rebased branch.
3. Integrate: `cd` to the main checkout and run `git merge --ff-only <branch>`.
4. Clean up: `git worktree remove .worktrees/<id>` and `git branch -d <branch>`.
5. Push: `git push origin main`.

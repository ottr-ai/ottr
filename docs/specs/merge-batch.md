# One merge turn takes the finished cards behind it (OTTR-1758)

A project runs one merge turn at a time, and each turn needs 17 to 30 minutes. With `mergeBatch` above 1, the merge turn of the first card (the lead) also carries the finished cards behind it (the companions). The gates run one time, on the result.

## Behavior

1. **Setting.** `mergeBatch`, an integer from 1 to 10, default 1. With 1 there is no list, no prompt text and no extra Git read.
2. **Choice.** `mergeCompanions` (`src/scheduler.ts`, pure) returns the queued merges that `mergeSlot` could start now, in its order (the cards of a live release first), without the lead, at most `mergeBatch - 1`. It leaves out a card that waits for a recovery turn (`pushRetries` above 0), a review, a release, a card with a pull request of its own or a source pull request, with an approved or parked hold, with a text or a picture of a person, and a card that is itself a lead with companions. PR mode has no companions.
3. **List.** The first merge prompt locks the chosen cards, and then reads Git. It keeps a card when its worktree is clean (`isClean`) and stands on the same commit as its branch (`cardHead`), it has at least one commit that the target lacks, and it has no merge commit. A lead whose worktree and branch differ carries no card. A card that shares work with the lead, or with a card before it, stays out. So a listed commit on the lead's branch can only come from this merge. It writes them to `tasks.merge_batch`, a JSON list of `{ id, base, head }`, in one write before the agent starts. `base` is the parent of the first commit that the target lacks. Null means "not chosen yet". A stored list gets no new card, also when it is empty. A reply into a session chooses no card. A lead that is not itself a plain merge takes no companions.
4. **Prompt.** `mergePrompt` names each companion that rides, with its cherry-pick command.
5. **Lock.** `carriedBy` (`src/turn.ts`) maps each card that rides to its lead while the lead's turn runs. Each edit of a person (`withTask` in `src/app.ts`) and a cancel then answer 409: "<id> merges together with <lead> now. Stop <lead> first." A steer with pictures gets this answer before the save of the pictures. So a card cannot change while its commits are in a running merge, and no push needs a check. Each exit of the turn removes the locks. Merge turns run on the server, so a restart ends the turn and the locks together.
6. **Later turns of the lead.** Each later merge turn, also a reply into the session, compares the list with the cards. A card that can still ride, with the same head and inside the current `mergeBatch`, gets its lock again. A card that cannot, and whose work is not on the target, gives this line in the prompt: "<id> left this merge ...". In PR mode, no card can ride.
7. **Safety net.** After the report `integrated`, and before the root gate, the pull request or the fast-forward, the server reads the cards that left one time. It reads the head that ships: the head of the worktree, in PR mode the card branch. When that head still holds such a commit as the same patch, the lead parks with the line of point 6. A failed read parks too.
8. **End of a companion.** Nothing new: `settleCarriedMerge` ends it at the start of its merge turn.

## Decisions of the operator

The operator decision of 2027-01-01 "replaces the card text where they differ". It differs from point 4 and from the acceptance checks c and d of the card. Points 5 and 7 are the result:

- "a carried card cannot change while the lead's turn runs. Then no check at the push is necessary." A cancel or a message during the turn answers 409. It does not stop the merge.
- "When the branch still holds such a commit, park the lead with the same text." The lead does not queue a repair turn by itself.
- "Drop the proof by author and time (findings 10 and 11): only the same patch counts."
- "After a failed push the cards behave like the lead itself today: what is on the local target stays there."

## Limits

- After a failed push, the carried commits stay on the local target, like the commits of the lead. A card that leaves after that can still reach origin.
- The safety net does not find a cherry-pick with a resolved conflict, because its patch is different.
- A companion whose conflict the lead resolved runs its own short merge turn.
- The line of point 6 does not name a rebase. The lead can then lose one more turn when another card landed first.
- No check repeats at the push. A process that outlives the agent can move a head after point 7, as in each merge without companions.
- The merge lands the listed head of a companion. A commit that its branch gets during the turn stays on that branch and merges with its own turn.
- A failed Git read at the choice leaves that card out.
- When the target branch of the project changes between two turns of the lead, a card that still rides can bring more commits than its stored range.

## Acceptance

- Sequence tests in `src/turn.test.ts`, with real Git: three cards with one push, a conflict that stays out, the locks and their release, a card that leaves between two turns, PR mode, and a server restart. `src/app.test.ts` proves the 409 of the edit routes.
- A property test for `mergeCompanions`.
- Both migration paths converge (`merge_batch`, nullable text).

## Non-goals

The server makes no commit and no branch for a batch. There is no batch in PR mode.

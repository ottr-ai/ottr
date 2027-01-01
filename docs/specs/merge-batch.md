# One merge turn takes the finished cards behind it (OTTR-1758)

A project runs one merge turn at a time, and each turn needs 17 to 30 minutes. With `mergeBatch` above 1, the merge turn of the first card (the lead) also carries the finished cards behind it (the companions). The gates run one time, on the result.

## Behavior

1. **Setting.** `mergeBatch`, an integer from 1 to 10, default 1. With 1 there is no list, no prompt text and no extra Git read.
2. **Choice.** `mergeCompanions` (`src/scheduler.ts`, pure) returns the queued merges that `mergeSlot` could start now, in queue order, without the lead, at most `mergeBatch - 1`. It leaves out a card that waits for a recovery turn (`pushRetries` above 0), a review, a release, a card with a pull request, with an approved or parked hold, with an instruction of a person, and a card that is itself a lead with companions. PR mode has no companions.
3. **List.** When the server builds the merge prompt, it keeps the companions with a clean worktree, at least one commit that the target lacks, and no merge commit. It writes `tasks.merge_batch`, a JSON list of `{ id, base, head }`, in one write before the agent starts. `base` is the merge base of the head and the target. Null means "not chosen yet". A later turn of the lead keeps the list, also an empty one. A lead that is a review, a release, a pull request card, a held card, or a card with an instruction of a person takes no companions.
4. **Prompt.** `mergePrompt` names each companion that can still merge, with its cherry-pick command.
5. **Check.** After the report `integrated`, the server checks each listed card whose work is on the branch and not on the target. It checks before the gates, and again before each push. The card must still be queued in `merging`, with the same head, and without a new instruction of a person. If one is not, the server pushes nothing and queues the merge turn again (`queueRebaseTurn`, the budget of a rejected push). When the budget is used, or the project has no origin to fetch from, the lead parks with the same text.
6. **End of a companion.** Nothing new: `settleCarriedMerge` ends it at the start of its merge turn.

A card is "on the branch" when the branch holds one of its commits as the same patch, or a commit with the same author and author time. The second proof finds a cherry-pick with a resolved conflict, which has a different patch.

## Error cases

- A failed Git read at the choice leaves that companion out. A failed Git read at the check stops the push.
- A cherry-pick with a resolved conflict has a different patch, so that companion runs its own merge turn.
- A server restart keeps the list, because it is a column of the card.
- The refusal text does not name a rebase. After such a refusal another card can land first, and then the lead loses one more turn.

## Acceptance

- Sequence tests in `src/turn.test.ts`, with real Git: three cards with one push, a conflict that stays out, a cancel, a message of a person, and a server restart.
- A property test for `mergeCompanions`.
- Both migration paths converge (`merge_batch`, nullable text).

## Non-goals

The server makes no commit and no branch for a batch. There is no batch in PR mode.

# Work-turn main guard (OTTR-1226)

Only a merge turn moves `refs/heads/<target>` of the project's main checkout. A work
turn that moves it anyway is undone or holds the project before anything merges.
Incidents: OTTR-1185 (2026-11-22) and OTTR-1156 (2026-11-23) fast-forwarded the ottr
main checkout from work turns; the operator reset main by hand both times.

## Behavior

- At each guarded work turn start (the same variant set the OTTR-708 cross-project
  guard covers: plain work and research turns, not release, interview, retro,
  board-check, grill, or scout), the board records the main checkout's target ref tip
  when the target branch is the checked-out branch. The value lands in two places: the
  run's in-memory state (`mainBefore`) and the task row (`tasks.main_base`), written
  before the agent starts.
- At the work turn settle, the board compares the live ref with the recorded value.
  The head the board's own merge machinery left (OTTR-708's `boardPushedHeads`) and a
  merge turn still in flight for the same project are discounted.
  - Unmoved or unreadable ref: nothing happens.
  - Moved tip is on the card branch (it is an ancestor of `refs/heads/<card branch>`):
    the board resets the branch back to the recorded value with `git reset --keep`
    (`resetBranchTo`) and logs one event line on the card. The card branch keeps every
    commit.
  - Moved tip is not on the card branch, or the reset refuses (`reset --keep` never
    overwrites uncommitted changes in the main checkout): the card parks `needs_you`
    with a question. The board forces no reset.
- Before a merge turn starts (at claim time, git reads outside the store claim
  transaction), the board compares the live ref with the card's recorded value under
  the same discounts. The board's in-memory merge head and the origin tracking ref are
  discounts, so a merge that landed and pushed, or one that left main unpushed (the
  push-hold machinery owns that state), never reads as a move.
  - Moved tip on the card branch: reset back, log the event, claim proceeds.
  - Moved tip not on the card branch, or a refused reset: the claim is denied with the
    question as the card's reason. Every queued merge of the project is denied the same
    way while main sits at the moved tip, so the project holds until the user resolves
    main.
- The settle records the head a merge left into the card row (`main_base` = that head),
  so a re-merge of the same card never sees the board's own advance as a move.

The user question names the moved tip, the card branch, and the recorded value, and
asks the user to reset the main checkout back or approve the commit, then reply.

## State

New nullable task column `main_base` (TEXT). Null reads as "no recorded base": rows
from older builds, cards that never ran a guarded work turn, and release, review, and
other non-work cards. Only the guarded work turn dispatch writes it from the recorded
tip, and only the merge settle refreshes it to the head the merge left.

## Boundaries and error cases

- Gitless projects and main checkouts whose target branch is not the checked-out
  branch are skipped (nothing provable to protect; `resetBranchTo` refuses those
  anyway).
- A cancelled card never claims; a reset that already ran for a claim that then fails
  is harmless (it restores the recorded value).
- A work turn of another card that starts while main sits at an unexplained tip
  records that tip as its own base. The parked question stays open and the merge denials
  continue until the user resolves main; the task scope is the compare-restore-or-hold
  rule, not a work-start block.

## Acceptance checks

1. A fake work turn fast-forwards main to the card branch tip: main returns to the
   recorded ref, the card branch keeps the commits, and the card log carries the event
   line.
2. A fake work turn moves main to a commit not on the card branch: the card parks with
   the question, main stays untouched, and a queued merge of another card is denied at
   claim with the same question (the project holds).
3. A move on the card branch whose `git reset --keep` refuses (uncommitted changes in
   the main checkout) parks the card with the refusal question and no forced reset.

## Non-goals

- No change to merge turns or to the push flow.
- No work-turn start block for cards that begin on an already-moved main.
- Making the ref unwritable for the turn uid (task change 2): server and worker
  processes share the uid on the shared mount, git ref updates go through a lockfile
  rename that a file mode does not stop, and a `reference-transaction` hook would be
  worker-planted and so would guard nothing. Not implementable on this platform
  without breaking the board's own merge writes.

# Work-turn main guard (OTTR-1226)

Only a merge turn moves `refs/heads/<target>` of the project's main checkout. A work
turn that moves it anyway is undone or holds the project before anything merges.
Incidents: OTTR-1185 (2026-11-22) and OTTR-1156 (2026-11-23) fast-forwarded the ottr
main checkout from work turns; the operator reset main by hand both times.

## Behavior

- At each guarded work turn start (the same variant set the OTTR-708 cross-project
  guard covers: plain work and research turns, not release, interview, retro,
  board-check, grill, or scout), the board records the main checkout's target ref tip
  into the run's in-memory state (`mainBefore`) and the task row (`tasks.main_base`),
  written before the agent starts. The read is independent of the checkout state, so a
  turn that moves main and then detaches the main checkout still leaves a comparable
  record. Send-back 6 replaced the baseline model: `mainBefore` is the pre-run tip —
  a change-detection fact, never a trust claim. The latch decides only whether the
  turn runs under a hold (latch on the live tip or on a descendant of it), and the
  row's base records the live tip only outside a hold, so it never carries an
  unexplained tip. Under a hold the settle never restores from `mainBefore`; it only
  answers "did main move during this turn", and any move — from the latched tip, or
  from a card with no recorded base at all — re-latches the new tip and parks with
  the hold question (an inert guard let a held card's move reach a merge claim that
  treated the new tip as resolution). Main moving off the latched tip to an
  unrelated commit clears the latch here, and the fresh tip is recorded as a trusted
  baseline with the guard running as always.
- The guard runs at every guarded work settle — the normal settle and the killed-run
  settle (stopped, cancelled) alike, also when the card already parks. The illicit
  fast-forward under an integrated report parks with "Work turns do not merge" and
  must still go back. The card branch for the containment check comes from the run's
  location (`loc.branch`), which prepare fills on a card's first turn. A merge turn of
  the same project in flight is no skip: its machinery legitimately moves the target
  to the merger's branch tip, so that tip is a discount, and any other tip the work
  turn produced still restores or latches before the merger's push can run over it.
  - Unmoved, unreadable ref, the head the board's merge machinery recorded, or the
    in-flight merger's branch tip: nothing happens.
  - Moved tip is on the card branch (it is an ancestor of the card branch head): the
    board resets the branch back to the recorded value with `git reset --keep`
    (`resetBranchTo`) and logs one event line on the card. The card branch keeps every
    commit. The restore does not depend on the main checkout still having the branch
    checked out; when the reset refuses — uncommitted changes, or the checkout no
    longer names the branch — the board forces nothing and treats it as a hold.
  - Moved tip is not on the card branch, or the reset refused: the ask replaces the
    card's park reason (the ask is the actionable one; the turn row and log keep the
    old text) and the tip is latched as an unresolved project violation.
- Before a merge turn starts (at claim time, git reads outside the store claim
  transaction), two holds run in order:
  1. The project latch: the unresolved tip the guard latched lives in the project
     settings kv (`getMainHoldTip`, the same board-internal mark pattern as the
     board-check key), so it survives replies, cancellations, and restarts. While the
     live tip still matches the latched one, every queued merge of the project denies
     with the hold question, whatever its own recorded base is (a card whose work turn
     ran after the violation, or a legacy row without a base, must not inherit the
     violation). When main moved off the latched tip, the user resolved it: the latch
     clears and the hold lifts. A live tip that contains the latched tip is the same
     unresolved advance, extended: it holds too. The active merge obeys the latch
     too: `serverPush`
     refuses to push while the live target tip equals the latched one or contains it
     (a descendant the settle has not re-latched yet is the same unexplained advance),
     so an in-flight merger cannot publish a concurrent work turn's advance; the
     settle parks the card with the hold and the latch stays until main is resolved.
     Park reasons are never
     parsed; the dispatch that records a work turn's base checks the same latch:
     while it holds the live tip, the guard stays armed with it and the row keeps its
     older base (the settle re-latches any move, never restoring to it); when main
     moved off the latched tip, the fresh tip is a trusted
     baseline again — the latch clears, the base is recorded, and the guard stays
     armed.
  2. The card's own recorded base, compared under the same discounts as the settle:
     the head the board's own merge machinery left — the cross-project discount map,
     which the recovery stamps the moment it lands, plus the origin tracking ref. A
     moved tip on the card branch resets back, is logged, and the claim
     proceeds; anything else latches and denies with the question. `mainUnpushed` is
     no skip: it proves only that main has local-only commits, not that the board made
     them, so a push-retry merge cannot start over an unexplained advance. The settle
     refreshed the merging card's base to the head its merge left, so a re-merge reads
     unmoved.
- The merge settle records the head into two caches only when the board provably set
  it: the cross-project discount map keeps the checkout HEAD (it compares checkout
  heads), while the guard's own consumers read the proven target tip
  (`boardProvenTips`) — the hold-mismatch reset counts only when it actually landed
  (`resetTip` is stamped only when `resetBranchTo` landed; the mismatch flag alone is
  set before the reset and kept when it refused), the fast-forward only when the
  target ref sits at the card branch tip, and a target at the origin tip (the
  canonical pushed state). The card's recorded base also refreshes to the proven
  target tip. A live head matching none of these is a concurrent work turn's advance;
  recording it would launder that advance into a board-owned head, so the writes skip
  and the stale base keeps the next guard honest. A foreign detached head is never
  exempted as board-owned.

The user question names the moved tip, the card branch, and the recorded value, and
asks the user to reset the main checkout back or resolve the commit, then reply.

## State

New nullable task column `main_base` (TEXT). Null reads as "no recorded base": rows
from older builds, cards that never ran a guarded work turn, and release, review, and
other non-work cards. Only the guarded work turn dispatch writes it from the recorded
tip (skipped while the latch holds the tip), and only the merge settle refreshes it to
a head the board provably set. The unresolved-violation latch is the project settings
kv row `main-hold` (tracked state; the cleared state is the JSON null value, so no
settings row is ever deleted). Park reasons are display text only.

## Boundaries and error cases

- Gitless projects and unreadable refs are skipped (nothing provable to compare).
- A cancelled card never claims; a reset that already ran for a claim that then fails
  is harmless (it restores the recorded value). Cancelling the violating card does not
  lift the latch: main itself is still unresolved.
- A work turn that runs while a violation is latched keeps its own row base (the
  dispatch skips the write), its settle re-asks, and its merge claim is denied by the
  latch until the user resolves main.
- A failed push leaves main at the board's own merged head: the settle refreshed the
  merging card's base, and the in-memory or origin discounts cover other cards, so the
  push-hold flow behaves as before.

## Acceptance checks

1. A fake work turn fast-forwards main to the card branch tip: main returns to the
   recorded ref, the card branch keeps the commits, and the card log carries the event
   line.
2. A fake work turn moves main to a commit not on the card branch: the card parks with
   the question, main stays untouched, and a queued merge of another card is denied at
   claim with the same question (the project holds).
3. A move on the card branch whose `git reset --keep` refuses (staged changes in the
   main checkout) parks the card with the refusal question and no forced reset.
4. An integrated report over an on-card fast-forward still restores main before the
   "Work turns do not merge" park stands.
5. A first-turn card (no branch when claimed) restores against the branch its worktree
   step created, not the null claim snapshot.
6. A killed run (stopped) restores or latches the same way, and the stop park carries
   the ask when main moved stray.
7. A turn that moves main and detaches the main checkout still parks with the ask.
8. A legacy queued merge without a recorded base is denied while a violation is
   latched, as is a push-retry merge while `mainUnpushed` is true.
9. A work turn that starts or resumes while a violation is latched does not record the
   latched tip as its new base.
10. A merge settle never records a head the board's machinery did not provably set.
11. The latch survives a reply that clears the parked ask and the cancellation of the
    violating card; resetting main to a trusted commit lifts it on the next claim.
12. A turn that starts at the latched tip keeps change detection: its own advance
    re-latches the new tip and parks, and never restores to the latched base.
13. The active merge's push refuses a live target tip that contains the latched tip,
    not only an exact match.

## Non-goals

- No change to merge turns or to the push flow.
- No work-turn start block for cards that begin on an already-moved main (their merge
  claims hold via the latch; their settles re-ask).
- Making the ref unwritable for the turn uid (task change 2): the turn uid can differ
  from the server uid (root worker daemons spawn each turn under its project's uid,
  docs/specs/worker-turn-uid-isolation.md), so a mode bit could in principle separate
  them — but git updates refs through a lockfile create plus rename inside the shared
  `refs/heads/` directory, and a rename ignores the target file's mode: any
  writability that lets a worktree commit its card branch also lets a writer move
  main. Selective non-writability of one ref in a shared directory is not expressible
  without breaking worktree commits, and a `reference-transaction` hook would be
  worker-planted and so would guard nothing.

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
  location (`loc.branch`), which prepare fills on a card's first turn. The receipt
  of an active merge explains only its exact commit. A later read of its branch
  cannot create a discount.
  - Unmoved, unreadable ref, or the board's exact operation receipt: nothing happens.
  - Moved tip is on the card branch (it is an ancestor of the card branch head): the
    board resets the branch back to the recorded value with `git reset --keep`
    (`resetBranchTo`) and logs one event line on the card. The card branch keeps every
    commit. The restore does not depend on the main checkout still having the branch
    checked out; when the reset refuses — uncommitted changes, or the checkout no
    longer names the branch — the board forces nothing and treats it as a hold.
  - Moved tip is not on the card branch, or the reset refused: the ask replaces the
    card's park reason (the ask is the actionable one; the turn row and log keep the
    old text) and the tip is latched as an unresolved project violation. The one
    exception is the deferral below: while a merge turn of the project is still open,
    the settle parks without latching and waits on that merge's landing.
- The deferral (OTTR-1412): a stray tip that a still-open merge turn's landing will
  adjudicate must not latch. The latch would refuse that merge's own push
  (`serverPush`) before `serverMergePush` can run, so the receipt that explains the
  tip could never exist — the project deadlocks until an operator intervenes (the
  merge-settle-order work-check blocker of OTTR-1375). Instead the settle parks the
  work card with the deferral ask and a tracked `resumeWhenDone` on the open merge
  turn's card, and writes no latch. The merge settles: a landed push receipts the
  published tip (a project whose AGENTS.md keeps the agent-side merge lands the
  receipt for the tip its agent moved, through the landed push's own
  `onTargetUpdate`), the merge card reaches done, the supervisor's resume pass
  requeues the work card, and the released turn's guard re-judges clean against the
  fresh recorded base. When the awaited merge never lands (it fails, or the operator
  cancels it), the resume still fires on a cancelled target, and the re-judged guard
  then latches and asks. The deferral window writes no latch, and outside a latch
  context the dispatch baselines only what the settle's own verdict accepts
  ("none", under the same discounts: the board's pinned head, the receipt, and
  the operator's accepted resolution — never the origin tracking ref). The two
  latch contexts keep the documented rules, and the acceptance lives in project
  state (OTTR-1412 send-back): when a dispatch or claim clears a latch the live
  tip moved off, it records the replacement tip in the main-hold kv itself
  (`resolveMainHold`, a compare-and-write against the standing latch), and
  every guard — dispatch, claim, and settle — discounts that exact tip, so a
  second card with the same stale base baselines the operator's tip instead of
  re-latching it. An unadjudicated tip still cannot reach the row's base, and
  a tip equal to the merge's integration head stays indistinguishable from the
  agent-side merge that the landed push receipts. When the merge has an
  integration head, `mergePushPreflight` refuses any local target past that
  head, so a forged descendant tip cannot ride the push. A merge with no head
  has no such proof (see "Head-less merge pushes" in "Boundaries and error
  cases").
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
  2. The card's recorded base uses the same receipt as the settle, plus the origin
     tracking ref. A moved tip on the card branch resets back and the claim
     proceeds. Other moves latch the tip and deny the claim with the question.
     `mainUnpushed` does not prove ownership and cannot bypass this check.
- Both guards use one record of the board's target-ref update. The record contains
  the exact commit that the operation applies. The merge card's base uses that
  same commit. A later checkout HEAD or branch read cannot create an ownership
  record.

## A merge turn's own fast-forward is not a violation (OTTR-1375)

On 2026-11-29 the agent-data merge turn of AGEN-183 fast-forwarded that project's
main checkout itself (`git merge --ff-only`, as its AGENTS.md tells it) while the
work turn of AGEN-168 ran. The work settle saw the move, had no receipt for it,
and latched the pushed tip. The latch's only release was "main moved off the
latched tip", so a correct, pushed commit held every later merge for about ten
hours until the operator rewound main by hand.

Rule: a move of main during a work turn is not a violation when the new tip is at
or before the project's trusted-tip receipt (below), or when the board's own
in-memory receipt names it exactly. A work turn's own move still latches: a move
past the receipt tip is a violation as before.

Send-back rules (OTTR-1375 review):

- Decision (send-back 3, premise replaced; the latch-while-a-merge-is-open part is
  superseded by OTTR-1412's deferral above): the merge agent never moves main —
  the board's own server-side fast-forward does (OTTR-987). The earlier
  receipt-for-the-agent-ff approach was unsound: the agent-side ff's provenance is
  unprovable by construction (the agent's own movement is indistinguishable from a
  worker forgery in the shared gitdir), so no receipt for it can be claimed at
  settle time. Send-back 3 answered that deadlock with "latch and let the merge's
  push refuse"; the OTTR-1375 work check proved that refusal precedes
  `serverMergePush`, so the receipt that explains the tip could never exist and the
  hold never lifted without an operator. OTTR-1412 replaces the immediate latch
  with the deferral: while a merge turn of the project is still open, the work
  settle parks on that merge's card without latching, and the merge's own landing
  stays the only adjudicator of the tip. The deferral does not read a shared
  ref to exempt a tip, and no exemption reads a live head. The preflight guards
  of the merge push stay in force when the merge has an integration head. See
  "Head-less merge pushes" in "Boundaries and error cases" for the case that
  has no head.
- The active merge's push never reads a live head to exempt its own tip: the
  earlier "publishes its own integration head" exemption re-resolved the
  worktree HEAD or the task branch at push time — shared refs a worker can
  rewrite after the agent reported — and is removed. The active merge's hold
  release uses only the receipt, and the deadlock coverage comes from the
  decision above.
- Every latch clear is compare-and-clear and targets the observed latch
  (`clearMainHoldIfTip(latched)`), never the live tip: a stale ancestor latch
  lifts even when the live tip moved past it on the receipt's cover, and a
  settle that re-latched another commit first keeps its hold. The operator's
  acceptance is one atomic settings operation (`acceptMainTip`): compare the
  latch, write the receipt, clear the latch.
- The Trust route validates SHA-1 and SHA-256 commit ids: the Git layer
  supports both object formats, and a SHA-256 repository's tips are 64 hex
  characters.
- The landed-before-attempt recovery path issues no receipt: its verdict reads
  the shared `refs/remotes/origin/<branch>` ref a worker can rewrite, so a
  receipt from it would launder a forged tip. The same holds for the OTTR-1365
  rebase recovery's reset, whose target comes from that ref: the reset moves
  main and keeps the card's base row, but the settle records no receipt for it
  (the settle is marked receipt-ineligible). Only the fast-forward it applies
  or verifies and the exact local tip a landed push publishes earn receipts.
- No push exemption reads a live head. The active merge publishes only what
  its operation receipts prove; a latched tip refuses the push (the operator
  resolves or trusts it). With the merge agent barred from moving main, the
  deadlock this once deferred against cannot form: no legitimate flow puts an
  unproven tip on main.
- Re-latching a hold keeps the record's mover attribution: the window scan's
  card first, else the prior record's card. A bare write would erase the
  attribution the asks and the report read.

### The trusted-tip receipt

One record per project: the settings kv row `main-receipt`, JSON
`{tip, branch, at, by?}` (`by` is `"operator"` on the Trust action, absent on a
board write). It names the exact commit and branch of the last tip the board's
own merge machinery landed:

- `serverFastForward` reports the pinned commit it applied or verified (the
  no-op "the target already holds the head" case included — the case where the
  merge agent still merges per its project's AGENTS.md).
- A landed push reports the exact local tip it published (`serverMergePush`
  fires its `onTargetUpdate` callback on the pushed path and on the
  landed-before-attempt path, and returns the tip as `result.tip`). The
  board's other landed pushes record the same receipt (OTTR-1412): the
  operator's Push to origin route, the supervisor's main-checkout pass push,
  and the post-release landing record the pinned commit they published.
- The operator's "Trust this tip" action writes the tip it accepted.
- The operator's acceptance is the trust floor, not a ceiling (OTTR-1412):
  a later board landing that provably extends it — a strict descendant in
  the repository — supersedes the floor and earns its own receipt, so the
  accepted tip stays covered while the published tip is receipted. An older,
  unrelated, or unresolvable tip never overwrites the floor; the guards then
  hold the unexplained tip until the operator resolves it. Every board
  landing site records through the one shared helper (`recordLandedReceipt`),
  which proves the extension with the repository's own merge-base and re-reads
  the standing row at execution time, so an acceptance landing in a caller's
  read gap still wins.

A raw read of `refs/remotes/origin/<branch>` is never the record: the agent can
rewrite refs in the worker-writable common gitdir (a planted fetch refspec), so
a fresh tracking-ref read proves nothing. The receipt is written only by the
store queue from the board's own operation results, and the agent cannot write
it. Exemption compares with ancestry against the receipt tip, never with a new
ref read.

The merge settle persists the receipt in `recordMainBase` next to the card's
`main_base` row, so it survives a restart like the row does. The in-memory
`boardPushedHeads` exact receipts stay the first discount; the receipt kv adds
the restart-surviving, ancestor-or-equal discount.

### The verdict and release rule

- Work settle (`applyMainGuard`): a moved tip at or before the receipt tip (same
  branch) is "none" — no reset, no latch. The receipt check runs before the
  on-card reset: a receipt-covered tip is never rewound.
- Merge claim: while the latch holds, a live tip at or before the receipt tip
  clears the latch (the server published that state) and the claim proceeds.
  The claim's base compare discounts the receipt the same way.
- Active merge (`serverPush`): the same release replaces the refusal, so a
  latched state that origin already holds can push.
- A tip past the receipt tip stays a violation everywhere: the exemption is
  ancestor-or-equal only.

### The hold question names the mover

When the settle latches a stray tip, the board scans the project's turn rows
(`openOrRecentTurns(runStartedAt)`) for a merge turn (`kind === "merge"`) whose
window `[startedAt, endedAt or now]` overlaps the guard window
`[runStartedAt, now]`, the settling turn excluded. When one exists, the latch
record carries `by` (the card id) and the ask names it; when none exists, the
ask stays unnamed. The held-merge ask reads `by` from the latch record. No park
reason is ever parsed: `by` travels in the kv record.

### Trust this tip

The operator clears a hold without a rewind:

- The project view carries the latch (`ProjectView.mainHold`) on `/api/state`,
  so the project advisories strip shows it while it stands.
- The board action `POST /api/projects/:project/main-trust` with `{tip}`:
  refuses with 409 when no latch stands, when the latch names another tip, or
  when main no longer sits exactly at that tip. On success it writes the
  receipt (`by: "operator"`), clears the latch for exactly that tip, appends
  one log line to every parked card of the project whose park reason is the
  hold ask, and returns the fresh project view. Queued merges proceed at the
  next claim: the receipt exemption covers the live tip, and the claim's base
  compare discounts it, so no card's recorded base needs a rewrite.
- A merge the active merge's push hold refusal parked (OTTR-1226 send-back 4:
  `serverPush` refused, the settle left the card at merging/needs_you behind
  `MAIN_HOLD_PUSH_PARK_PREFIX`) re-queues in the same action: the decision log
  line lands on its card, the park reason clears, and the merge runs at the
  next claim, where the receipt covers the accepted tip and the push proceeds.
  The route matches that exact park prefix, so a push-failure park the hold
  did not cause stays needs_you until its own reply.
- The card drawer shows the same action on a card parked with the hold ask when
  `ProjectView.mainHold` stands. The drawer gates the button on the state field
  and the ask prefix, never on parsed park reasons; the route re-validates the
  tip, so a stale button can only get a 409.

### The board report wait reason

A queued merge that the latch denies reads the hold in the board report instead
of "queued with no hold found": `/api/state` ships `mainHold` on the project
view, `queuedHolds` in the check-ottr-board report adds a `main hold at <tip>`
note while it stands, and the skill's verdict table names it.

### Wording (board copy, not src/prompts.ts)

No `src/prompts.ts` change: the main-guard asks live in `src/turn.ts` and no
agent-facing prompt changes. Added board copy:

- Ask, mover known, inserted after the first sentence of the settle ask:
  `A merge turn of card <id> ran in this window and may have moved main.`
- Deferral ask (OTTR-1412), the park a settle writes while a merge turn of the
  project is still open: starts with the shared prefix, names the moved tip and
  the card branch, then names the open merge card and the wait:
  `Main moved to <tip>, which is not on the card branch <branch>. A merge turn of
  card <id> is still settling; its landing will verify this tip and receipt it, or
  refuse it. This card waits for that merge to settle, and the board re-checks
  then.` The park carries no Trust button: `ProjectView.mainHold` is null while no
  latch stands.
- Held-merge ask, mover known, inserted after the first sentence:
  `(card <id> moved it)`
- Project advisory: `Main holds at <code><tip></code>: a work turn moved main
  and the tip is not resolved. Merges of this project wait.` with the
  `Trust this tip` button.
- Drawer button title: `Accepts the latched main tip and lifts the hold; the
  queued merges start at the next tick.`

## Receipt invariant

The bug class is **TOCTOU provenance laundering**: code treats a later observation
of shared state as the result of its own earlier operation. Operation success
proves no ownership of a subsequent ref value.

Assumptions:

- A work turn can change shared refs between any two asynchronous calls.
- The board's private Git directory is outside the worker workspace.
- A receipt identifies the target commit, not the checkout HEAD.

The board records receipts at the operation boundary:

- A fast-forward reports its pinned integration commit after success. A target
  that already contains that commit produces no receipt for its unknown descendant.
- A reset reports its requested commit only after success.
- A rebase requires this merge's receipt (`st.mainTip`) as its expected base.
  A null receipt or a different live main refuses recovery before replay.
  The private detached HEAD starts from the receipt, not from shared main.
  The operation applies its result with the receipt as the expected old ref value.
  A live ref read can check equality, but cannot supply the expected base.
- One helper stores the receipt for both guards. The merge settle copies that
  receipt into the card's base without new ownership checks against shared refs.

The receipt fixes the rebase input and its expected old ref value. The private
HEAD fixes its output. Tests cover foreign writes before replay, before the ref
update, and after the ref update. Receipts survive a failed push in the current loop.
The card's base preserves the receipt across a restart.

The user question names the moved tip, the card branch, and the recorded value, and
asks the user to reset the main checkout back or resolve the commit, then reply.

## State

New nullable task column `main_base` (TEXT). Null reads as "no recorded base": rows
from older builds, cards that never ran a guarded work turn, and release, review, and
other non-work cards. Only the guarded work turn dispatch writes it from the recorded
tip (skipped while the latch holds the tip), and only the merge settle refreshes it to
a head the board provably set. The unresolved-violation latch is the project settings
kv row `main-hold` (tracked state; the cleared state is the JSON null value, so no
settings row is ever deleted). The row also holds the operator's accepted resolution
of a hold (OTTR-1412): JSON `{resolvedTip, prior, at}`, written by
`resolveMainHold` when a dispatch or claim clears a latch the live tip moved off.
The shape is not a latch (`getMainHoldTip` and `getMainHold` read it as null), and
every guard — dispatch, claim, and settle — discounts its exact tip, so the
acceptance lives in project state rather than on one card's row. A later hold
overwrites the record with a latch again. Park reasons are display text only.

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
- A rebase requires a non-null receipt. A leftover rebase state in the main checkout is
  recovered first, and a checkout that sits on another branch is switched to the target
  branch (OTTR-1038), both sealed. After that, a dirty checkout or a live main that
  differs from the receipt refuses recovery. A later ref move fails the
  expected-old-value update without a receipt or a forced reset.
- Head-less merge pushes (OTTR-1412 residual). The preflight guards of
  `serverMergePush` prove a tip only when the merge has an integration head:
  the worktree HEAD, or the task branch tip. With a head, a local target that
  is not an ancestor of the head fails the fast-forward, and a local target
  past the head fails the strict check. A merge that removed its worktree and
  its task branch before it reported has no head. This push keeps only the
  older proof that main is ahead of origin, and the landed push records the
  receipt for the tip it published. The deferral gives such a merge no new
  proof. A tip that a worker wrote into a writable `refs/heads/<target>`
  during the merge window can then reach origin with a receipt. The window had
  the same gap before the deferral: only a concurrent guarded work settle
  covered it, with the latch. The OTTR-1365 layout closes the gap, because the
  turn uid cannot write `refs/heads/<target>`. A project that runs without
  that layout is exposed in this one case.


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
14. A concurrent work turn changes main after a rebase result. The board records
    only the rebase receipt and the work guard holds the unexplained move.
15. One loop observes the actual foreign detached HEAD during the merge settle.
    A later work turn moves main there and the same loop holds the move.
16. For fast-forward, reset, and rebase receipts, a subsequent foreign ref value
    never becomes a guard exemption or the merge card's base.
17. A fixed-seed property covers 100 real-Git cases. Foreign writes occur before
    replay, before the ref update, and after the ref update. The first two cases
    refuse recovery. The last case preserves the exact applied receipt.
18. A real rebase helper runs through the turn loop after a rejected push.
    A foreign main move during the fetch refuses recovery. No merge gate or retry
    push runs, and the work guard holds the foreign tip.
19. A missing merge receipt refuses recovery without a ref update.
20. Sequence (real git repos, real store, fails before the change): a merge turn
    fast-forwards main while a work turn of another card runs; the work settle
    does not latch, and the next merge starts.
21. A work turn's own stray move past the receipt tip still latches, with the
    receipt present.
22. Trust this tip: the latch clears for that commit only; a later foreign move
    latches again. A tip mismatch and a moved main refuse with 409.
23. The latch release fires only when the live tip is at or before the receipt
    tip of the same branch; a descendant of the receipt tip holds.
24. A queued merge under the latch reads the main hold in the board report.
25. A main move during an open merge run defers, never latches (OTTR-1412; the
    send-back 3 latch-and-refuse contract is superseded): the work settle parks
    with the deferral ask and a tracked wait on the open merge card, and the
    merge's own push can still land its receipt.
26. acceptMainTip and clearMainHoldIfTip are compare-and-clear: a latch that
    moved to another tip refuses the operation and keeps its hold.
27. An operator acceptance landing mid-settle keeps its receipt: the settle's
    receipt write re-reads the standing receipt inside one queued operation
    and never overwrites an operator receipt (send-back 2).
28. A re-latch of the hold keeps the mover attribution of the standing record.
29. The push refuses a latched tip however the live refs name it: no
    exemption reads a live head, so a worker-rewritten worktree HEAD or task
    branch cannot publish a foreign tip or earn a receipt (send-back 2).
30. A receipt-covered live tip clears the OBSERVED latch: a stale ancestor
    latch lifts at the claim and at the push, and a later legitimate
    fast-forward proceeds (send-back 3).
31. The Trust route accepts a 64-hex SHA-256 tip from a real SHA-256
    repository (send-back 3).
32. The deferral sequence (OTTR-1412, real git repos, real store, real push,
    fails before the change): the merge agent moves main mid-window and holds
    its integrated report; the work turn settles first. The settle latches
    nothing, parks with the deferral ask naming the open merge card, and
    stores `resumeWhenDone` on it. The merge then lands: origin holds the tip,
    the receipt names it, the merge card reaches done. After the
    supervisor-shaped resume the released turn settles clean: no hold, no
    latch, the wait spent.
33. A killed run inside the same window defers the same way: the stop park
    carries the deferral ask and the tracked wait, and no latch stands.
34. The operator's resolution of a hold (main replaced by an unrelated tip
    while a latch stood) baselines at dispatch: the latch clears, the
    replacement tip becomes the recorded base, and the card settles clean
    without a re-latch (OTTR-1412 send-back 3).
35. The accepted resolution lives in the main-hold kv: a second card with the
    same stale base baselines the operator's tip instead of re-latching it,
    and the row reads as no latch while the resolution stands (OTTR-1412
    send-back).


## Non-goals

- No change to the merge or push workflow. Internal operations return exact receipts.
- No work-turn start block for cards that begin on an already-moved main (their merge
  claims hold via the latch; their settles re-ask).
- Making the ref unwritable for the turn uid (task change 2) in this card. Git updates
  refs through a lockfile create plus rename inside `refs/heads/`, and a rename ignores
  the target file's mode, so a mode bit on one ref file guards nothing. OTTR-1365
  ([main-checkout-guard.md](main-checkout-guard.md)) closes this differently: card refs
  live in `refs/heads/ott/`, so the root daemon makes `refs/heads/` itself server-owned
  and gives the turn uid only `refs/heads/ott/`.

# Delta review of a release's late commits

A release card reviews its late commits in the same card, so a release with findings can
publish without a second release. This spec supersedes the non-goal paragraph of
`docs/specs/late-commits-in-release-approval.md` (the second review is now a goal, scoped
to the late range).

## Problem

A release card holds until the finding cards of its review merge (`reviewHoldFor`,
src/scheduler.ts), so the target always moves when a review has findings. The publish tags
the target's head while `OTTR_RELEASE_COMMIT` names the card's base (src/release.ts
`releaseEnv`, src/turn.ts `runReleaseCommandPublish` passes `sha: base`). A strict release
command refuses that mismatch: Velvarr's scripts/release.mjs fails with "main moved since
the review; the late commits were never reviewed - start a new release in Ottr". VELV-315
and VELV-327 died this way; each retry repeats a full review of about 2.5 hours and can
loop without end.

## Behavior

### The delta gate

Two call sites attempt a release publish. Both run the delta gate first:

- `parkReviewDone` (src/turn.ts): a release card's turn (the review, a delta review, or an
  operator reply) classified done with the findings hold clear.
- `settleReleaseCard` (src/turn.ts): the schedule tick settles a held release card whose
  findings are done.

The gate is the single authority for the delta's range pair, and it never fails open.
It resolves the head through `publishTargetHead` (`resolveTarget` with a fetch, plus the
pinned origin's own ls-remote tip), re-reads the card's base from the store (or takes the
settled base when the same settle just advanced it, which the row holds only after the
settle's final write), and reads `lateCommits(base, head, findingHeads)` over that pair.
An outside push that exists only remotely therefore makes the range non-empty before the
publish tags it. The gate's head rides its `publish` decision, and the publish re-reads
the head the same way before it tags: a read that names a different commit refuses the
publish (OTTR-1537) — the card parks `needs_you`, and a reply runs the gate over the new
range. Then:

- Empty range: the publish runs as today.
- Unreadable range (the head read or the range log fails): the card parks `needs_you`
  with the read error named — coverage that cannot be proved must not publish. A reply
  retries, and the gate runs again on the retry.
- Non-empty range, `deltaReviews >= MAX_DELTA_ROUNDS` (3): the card parks `needs_you` with
  the bound reason below.
- Non-empty range where the range is exactly the done finding cards' merge commits —
  one commit per finding card whose merge landed inside the range, each at its recorded
  `merge_head`, in done order, and nothing else (`lateRangeFromFindings`): the gate
  queues a delta review turn whose prompt names the decided pair `base..head` — never a
  settle snapshot.
- Any other non-empty range: when the project setting `autoDeltaReview` is on (the
  default), the gate queues the delta review turn like the exact-shape range above. When
  the setting is off, the card parks `needs_you` with the offer reason below, and the
  drawer action starts the delta review.

The exact shape is required for a start without the setting because the drawer's
positional marks cannot prove provenance: a direct push inside a finding's segment
carries the same "review fix" mark as the finding's own merge. With `autoDeltaReview` on,
the board starts the delta for every late range, because the operator started every
offered delta by hand (VELV-405, CLIP-237). The round bound still applies. A project
that wants to sanction each direct push turns the setting off.

Skip rule: one, the answer to the gate's own question (see "The question"). Every other
user reply to any park (the offer, the bound, a release-command failure, an ask) runs the
gate again on the reply's settle, because a reply approves nothing but the text it
answers. The operator's escapes from a parked release are that question, the drawer's
delta-review action, or cancelling the release and starting a new one.
`settleReleaseCard` has no turn, so it always gates. No other code path publishes a
release: the boot pass that finishes pushed merge cards skips review and release cards
(their branch tip is the reviewed base, which origin always holds, so the pushed-merge
proof would pass vacuously and mark a held release done without its publish or its delta
gate).

### The delta review turn

A delta review is a turn on the release card itself. The queue write (transaction, see
below) sets `stage in_progress`, `state queued`, `needsReason null`, `pendingPrompt` to the
delta prompt (src/prompts.ts `deltaReviewPrompt`, the wording below), `pendingBy
"supervisor"`, `deltaReviews` incremented, and `deltaReviewHead` to the head the delta
reviews. The scheduler dispatches it like any work turn. The turn resumes the release
review session with the delta prompt as a reply (`replyTurnPrompt`), so it gets the same
read-only treatment, review env, and outcome rules as the release review.

MicroVM projects: the guest never sees the host worktree's checkout, so the dispatch
carries the reviewed head — `vmGrantFor` reads it from the fresh row (the delta marker
plus `deltaReviewHead`), the spec and the guest request carry it as `vm.deltaHead`, and
`vmGuest` checks it out (detached) in the fresh clone before omp starts; a failed
checkout fails the run loudly. Absent, the guest clones the branch tip like every other
run — and because a release card never commits, the branch tip is the pre-delta base,
which is exactly why the head must ride the dispatch.

The turn reviews only the late range: read-only, in the release card's worktree, which
`prepareTurnWorktree` checks out (`git checkout --detach`) at `deltaReviewHead` before the
run when the card is a release card with a supervisor pending prompt that starts with the
delta marker and a non-null `deltaReviewHead`. A failed checkout fails the turn start
loudly. One state recovers: a board process killed mid-checkout leaves some worktree
files at the head while the entry's index and HEAD stay at the base, and every retry
then refuses with an overwrite error. The checkout detects that one state and forces
the checkout when every changed path already holds the head's bytes or a state the
checkout reaches anyway; any other local change still fails the turn start loudly.
The prompt scopes the review to the range, runs the project gates on the head
worktree, and runs the delta mutation gate over the range
(`bun run test:mutation:delta <base> <head>`; scripts/mutation-delta.ts takes any refs).
Findings are recorded with `propose_task` like a release review's; the second-model check
files the kept ones as finding cards, and a new finding clears `findingsCheckedAt`
(store), so the existing check machinery covers delta findings with no change.

### The clean delta: base move

When a delta review turn settles done with no findings recorded this run (the findings
hold above already catches recorded findings), the settle moves the card's base to
`deltaReviewHead` — the head the delta actually reviewed — in the same card write as the
outcome (`writeSettledCard` updateTask), and the planned notes become
`releaseNotesFor({ reviewed: base-before-move, sha: deltaReviewHead, notes:
task.releaseNotes, marked: lateCommits(base-before-move, deltaReviewHead, findingHeads),
rangeReviewed: true })`. The round reviewed the whole range, so no commit in it takes the
` (not reviewed)` mark, clean or with findings.
For an unedited card, these notes are the composition of the full range since the
previous tag. For edited notes, the late commits merge into the same-name sections
(docs/specs/release-notes-compose-at-publish.md).
The publish runs before that card write, so `publishReleaseCard` takes the gained notes
as an override parameter and passes them to both paths: the release command's notes file
and the GitHub release notes. The publish then runs with the new base:
`publishTaggedRelease` gets `reviewed = new base` (its head read makes the late range
empty; the notes stay as passed), and the release command gets `OTTR_RELEASE_COMMIT =
new base`. The release command contract is unchanged.

### The findings path

A delta review that records findings parks the card at `merging/idle` with FINDINGS_HOLD
like today, and the same settle advances the base and gains the notes: the round's range
`base..deltaReviewHead` is proven coverage whether it filed findings or not, so the
anchor the next delta continues from is always the base. `deltaReviewHead` stays on the
row for the drawer's status line. When those findings merge, `settleReviews` settles the
card, the gate runs, and the next delta's range is `base .. head` — only the commits
after the previous delta's head, because the base already sits there. Base only ever
moves in a settle that just reviewed the range it moves to: a queued-but-never-run round
(a dead worker, a model outage) leaves the base alone, so the next range re-covers the
unreviewed commits and the notes never lose them.

The settle reads `findingsCheckedAt` from the store row, never from the turn-start
snapshot. The release review's check stamped the card, and each finding the delta round
records clears the stamp during the run (`appendReviewFinding`). A snapshot read sees the
old stamp, skips the check, and the next tick parks the card with "waiting for the
review's stored findings to be checked" (VELV-405). The fresh read starts the check in
the delta round's own settle, so the round's findings are checked and filed with no
reply.

### The review check retry

The review check runs two attempts in the settle. When the last allowed attempt fails
because the verdict is not valid JSON, the settle runs one more attempt before it parks
(VELV-405 parked twice on this failure, and a re-run fixed it). Only one extra attempt
runs. A usage-limit hold and every other failure keep the two-attempt rule. The park
reason names the number of attempts that failed.

### Why the automatic start is safe

The release hold (`reviewHoldFor`) keeps every merge but the release's own findings off
the target from the release card's creation until the card lands done. A late range made
exactly of the findings' merge commits is the release's own sanctioned fixes:
re-reviewing them without a new operator decision cannot pull in foreign work. The
exact-shape rule is what makes that safe without the setting — positional marks would
pass an outside push inside a finding's segment. With `autoDeltaReview` on, any other
range shape — a direct push, a multi-commit finding integration — also starts the delta:
the delta reviews the late commits read-only, and the publish still ships only reviewed
commits. With the setting off, those shapes park for the operator, whose one drawer
click starts the delta.
`deltaReviewHead` is queue-time state: it picks the head the queued turn checks out and
names the commit this round's settle may advance the base to, nothing else.

### Start actions

- Automatic: the gate queues the delta when `deltaReviews < MAX_DELTA_ROUNDS` and the
  range is exactly the done findings' merge commits, or `autoDeltaReview` is on.
- Setting: `autoDeltaReview: boolean`, default `true` (`DEFAULT_SETTINGS`,
  `POST /api/projects/:project/settings`, the Releases card of the project settings).
  The settings table stores key/value rows, so the setting needs no schema change.
- Operator: `POST /api/projects/:project/tasks/:id/delta-review` (the drawer's
  "Review the late commits" button in the late-commits section). The route resolves the
  head the same fetched way the settle's gate does, and refuses (409) unless the card is
  a release card at `needs_you`, uncancelled, with a non-empty late range and
  `deltaReviews < MAX_DELTA_ROUNDS`. Two overlapping route calls queue one delta: the
  queue transaction re-reads the card and refuses when `pendingPrompt` is set or the
  card left `needs_you`. The queued prompt always names `base..head` — the reviewed
  base is the only anchor a queued round may trust.

### The interrupted round

A queued round can stop before its review settles: the run dies (a provider error, a
model the session cannot restore, a lost worker), or the run ends on a valid gate-slot
wait (`report_outcome needs_you` whose question carries the `GATE_SLOT_WAIT` marker,
src/runner.ts `gateSlotWaitRule`). A stop must not spend the round's review, and the
resume must re-run the same frozen range. Three facts make that possible:

- The turn row of the interrupted run holds the board-authored delta input
  (`input` with `inputBy "supervisor"`), and the card row holds the round's
  queue-time state: `deltaReviewHead`, `deltaReviews`, and the unmoved reviewed
  `base`. Together they are the round's record. A base moves only in a settle
  that reviewed the range it moves to, so an unfinished round leaves the base
  alone and the record's range stays the card's live range.
- Every board auto-resume of an interrupted delta round re-sends that stored
  input instead of a generic continue marker (`.` or a continuation text): the
  gate-slot wait rule, the worker-lost, background-wait, packed-refs-lock,
  OOM, usage-limit, and first model-restore rules, and the image-quarantine
  requeue. The model-restore requeue already rebuilt the raw input; the delta
  step above it now writes the same frozen input for every auto-resume.
- A mid-run steer that lands under an interrupted round rides under the frozen
  input (the frozen text leads, the steer trails), and the round keeps
  supervisor authorship: the settle recognizes the round by the input's marker
  prefix, and an operator note under board scope carries no scope of its own.

A stop's resume stamps `delta_retries` (one per interrupted round, the auto-resume
and the operator retry share it). `MAX_DELTA_RETRIES = 2`: two retries per
interrupted round after its initial attempt, shared by auto-resumes and operator
retries. The count resets when a new round queues and when a round settles (the
base advance rides the settle write, so a finished round's count is spent). An
auto-resume past the bound parks `needs_you` instead of requeueing, with the bound
named. It does not spend another round. An operator reply past the bound takes
the plain reply path: the turn runs the reply, the settle runs the delta gate,
and the gate re-decides like on every other park.

A valid gate-slot wait is not a stop (OTTR-1491). Nothing failed: the round only
waits for the host gate slot. The wait's queued Next re-sends the frozen input and
keeps `delta_retries` at its value, also when the bound is spent. The settle keys
on the queued Next whose reason starts with the `GATE_SLOT_WAIT` marker, so every
route into the gate-slot wait counts the same: the marker in the question or the
details, and the board's own queue reservation for the turn (OTTR-1482).
The gate slot's own restart bound (OTTR-1387, `GATE_SLOT_MAX_RESTARTS`) still
parks a jammed slot.
Real stops keep the bound as written above.

The operator's retry is the plain reply route (`POST .../reply`) on the parked
card. When the card is an uncancelled release card at `needs_you` with no queued
prompt, a non-null `deltaReviewHead`, and retries left, the route queues the
record's input (never the reply text; the reply text lands in the card log),
stamps the retry, and keeps `deltaReviews` and `deltaReviewHead`. The record is
valid only when the last turn's input is supervisor-authored, starts with the
delta marker, and names the card's live `base..deltaReviewHead` pair; a record
that names an overwritten head or a moved base is stale and the reply takes the
plain path. A user-authored turn input (`inputBy "user"`) is never a retry
record, so a reply can not forge one.

If the branch moves during the stop, the resume still finishes the frozen range
first: the retry ignores the target's new head, the resumed round settles, the
base advances to the frozen head, and only then does the settle's gate decide
the normal late range. The card row's partial-update writer carries
`delta_retries` like `delta_reviews`.

### The bound

`MAX_DELTA_ROUNDS = 3` counts queued delta rounds (`tasks.delta_reviews`). At the bound
the card parks `needs_you` with:

> 3 delta reviews ran and the target still moved past the reviewed commit. Start a new
> release from the board, or reply to publish anyway: the tag ships the commits after the
> last review, and a strict release command will refuse.

The offer park (non-auto range) reads:

> <n> commits moved onto the target after the reviewed commit and not all are merges of
> this release's finding cards. Start the delta review of the late commits from the
> drawer, or reply to publish anyway: the tag ships the late commits, and a strict release
> command will refuse.

### The question

The bound park and the offer park also set the card's `asked` field (OTTR-1675): "The
target moved past the reviewed commit <sha7>. Publish <version> from it?", with the one
option "Publish the reviewed commit <sha7>". A project with a release command gets no
question, because the command decides what it publishes.

The reply route gives the reply to `approveReviewedPublish` (src/turn.ts) first. When the
answer is this option and the card still waits with the same base, one transaction clears
the question and puts the card back to `merging/idle`. The approval of that base stays in
memory. The next tick settles the release, and no agent turn runs. The gate uses the
approval one time and returns the reviewed base. When the read of the late range fails,
the approval stays for the retry. The publish proves that the head it just read contains
the base, and tags the base. Without that proof the card parks, and nothing is published.
The notes hold only the commits up to the base, and the done card records the base as its
`mergeHead`.

Accepted limits:

- After a server restart between the answer and the publish, the card asks again. The publish itself stays idempotent (OTTR-1618).
- A red gate of the review that needs a recorded decision is not part of OTTR-1675.
- When a push lands on origin between the fetch and the read of the remote head, the new head is absent locally and the proof fails. Nothing is published, the card parks, and the next settle asks again.
- When the last turn of the card asked the same question word by word, the answer goes to the agent and publishes nothing.

## Prompt wording (delta review turn)

The board queues this text as supervisor input; the turn dispatch delivers it as a reply
into the release review session, which appends the rename, no-destruction, outcome, and
one-shot rules (`replyPrompt`). New wording lives here first; the release and review
prompts keep their wording (the propose_task mechanics paragraph is extracted verbatim
into a shared constant both use).

```
Delta review of release <version>'s late commits
The target moved past the reviewed commit <base> while the release waited for its findings. This worktree is checked out at <head>. Review the late range `<base>..<head>` (<n> commits) only: read what those commits change, and judge the code as it stands at <head>. The rest of the codebase keeps the coverage of the release review this session already ran; do not sweep it again.
Do not edit, commit, tag, push or release.
Check the README against these changes: if what it describes is stale for them, record that as a finding like any other.
Run the project's full verification from AGENTS.md at this worktree, with the delta mutation gate over the late range instead of the full mutation run: `bun run test:mutation:delta <base> <head>`. A surviving or uncovered mutant on a changed line of the range is a finding, unless the gate report gives a reason it cannot change behavior.
<the shared propose_task mechanics paragraph from reviewBody, verbatim>
```

The delta marker is the first line's prefix (`Delta review of release `): the gate
recognizes a completed delta turn by the last turn's stored `input` starting with it and
`inputBy === "supervisor"`, both board-authored state no agent reply can forge.

## Schema

Three additive columns on `tasks`:

- `delta_reviews INTEGER NOT NULL DEFAULT 0` — queued delta rounds.
- `delta_review_head TEXT` — the head the queued or last-run delta reviewed; null before
  the first delta.
- `delta_retries INTEGER NOT NULL DEFAULT 0` — retries spent on the current
  interrupted round (docs above); reset on a new round's queue and on a round's settle.

SQLite: ordered `addColumn` convergence in `ProjectStore.open`. PostgreSQL: numbered
steps in `projectMigrations` (`ALTER TABLE tasks ADD COLUMN delta_reviews bigint NOT NULL
DEFAULT 0; ALTER TABLE tasks ADD COLUMN delta_review_head text; ALTER TABLE tasks ADD
COLUMN delta_retries bigint NOT NULL DEFAULT 0`). The shared parity test compares the
fresh databases. No CHECK constraint changes, so no table rebuild.

## Boundaries

- Non-goals: changes to project release scripts; a tag on a commit no review covered (the
  publish tags the head, and the delta shrinks the unreviewed set to empty when it runs
  clean; an approved publish tags the reviewed base); new npm dependencies; changes to
  the merge order or review holds.
- The gate's head read is the tracking ref without a fetch; an outside push appears at the
  next fetch (any release action or board merge refreshes it) — the same bound the drawer
  list has.
- A lost omp session file makes the dispatch re-send the full release prompt with the
  delta text as a note; the delta text still names the range, and the log records the
  fresh session.
- The release command runs in the release worktree checked out (detached) at the new
  base. The worktree is clean (the review is read-only); a checkout failure fails the
  turn start loudly and parks the card.
- `delta_review_head` on a card whose delta turn failed to dispatch (a dead worker, a
  model outage) is stale until the next gate run overwrites it; the bound counts queued
  rounds, so a failed run consumes a round. The round's retries do not: a recoverable
  stop re-sends the frozen input within `MAX_DELTA_RETRIES` (docs above), and only a
  settle that reviews the range moves the base or spends a new round.

## Alternatives considered

- A fresh review card per late range: rejected — the release command would race the tag
  and the operator starts a second release, which is the failure this card removes.
- Automatic start on every late range with no setting: rejected — a direct push may carry
  intent only the operator can sanction. The `autoDeltaReview` setting keeps that choice
  for each project. The default is on because the operator started every offered delta
  by hand.
- Move the base when the delta is queued instead of settled: rejected — the base is the
  reviewed-of-record; moving before the review would let a publish slip past an
  unreviewed head when the delta fails to dispatch.

## Acceptance

- `src/turn.test.ts`, real store and real git fixture, fails before the change: a release
  card with one finding card; the finding merges and moves the target; a delta review with
  no finding runs; the release command fake receives the head as `OTTR_RELEASE_COMMIT`,
  and the card publishes.
- A test: with `autoDeltaReview` off, a late commit from outside the board does not start
  an automatic delta review, and the card parks with the offer; the drawer offers the
  action.
- A test, real store: with the default setting, the same late range queues the delta
  review round with no park.
- A test, real store: a delta round on a card whose earlier check stamped
  `findingsCheckedAt` records a finding, the same settle checks and files it, and the
  next tick does not park with the unchecked-findings hold.
- A test, real store: two review check attempts without a JSON verdict run a third
  attempt, and its valid verdict files the findings with no park.
- A test: a delta review with a finding holds the card, and the second delta's range is
  only the commits after the first delta's head.
- A test: the round bound parks the card with the bound reason.
- A test: two overlapping delta-review route calls queue exactly one delta.
- A test: a delta round stops on a valid gate-slot wait, and the auto-resume re-queues
  the frozen input with the round's number and head kept, one retry stamped, and the
  base unmoved; the resumed review alone moves the base and the publish receives it.
- A test: the run dies at a model start failure, the auto-retry carries the frozen
  input, and an operator reply on the second failure's park re-queues the record's
  input — never the reply text — with the round number kept.
- A test: the branch moves during the stop, the retry finishes the frozen range, and
  the normal late-range decision runs only after that settle.
- A test: a stale record (an overwritten head or a moved base) and a user-authored
  turn input take the plain reply path and change nothing.
- A test: the retry bound parks a past-bound gate wait and refuses a past-bound reply.
- `src/store.test.ts`: the columns round-trip and survive a reopen; the PostgreSQL parity
  test covers the new step.
- A UI test and a screenshot of the drawer with the delta review state.
- `bun run check` and `bun test` exit 0.

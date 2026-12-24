# Tracked resume waits for parked cards (OTTR-1401)

A card that parks `needs_you` can carry a tracked resume condition: a time
(`resumeAfter`) or a card id (`resumeWhenDone`). The board stores the condition
in tracked state, never parses it from the reason text. The supervisor queues
the card itself when the condition is met. Before this change, a reason that
only named a date ("Please resume this card after 2026-11-30T20:00:00Z.") never
resumed: clipshelf CLIP-188 and CLIP-191 needed two hand-resumes each. The
tracked hold (`holdUntil`, OTTR-1347/1277) already proves a tracked condition
resumes on its own; this spec gives agent-reported parks the same property.

## Behavior

1. `report_outcome` gains two optional params, both meaningful on `needs_you`
   only:
   - `resumeAfter`: an ISO 8601 time. The board parks the card and queues it
     with a fixed resume message when the time is over.
   - `resumeWhenDone`: a card id in this or another project (same shapes as
     `dependsOn`). The board queues the card with a fixed resume message when
     that card reaches `done` or is cancelled.
2. Fields on any other status (`ready`, `answered`, `integrated`,
   `superseded`) are ignored.
3. A `needs_you` outcome with `dependsOn` keeps today's requeue behavior: the
   dep hold wins and the resume fields are dropped (a dep-held card restarts
   when its deps finish; a date wait on top would queue nothing new). An ask
   park with a resume field is honored; the resume spends the ask (the fixed
   message replaces the pending answer, `replyPatch` clears `asked`).
4. The card parks `needs_you` with the agent's reason. The supervisor's
   per-tick pass (`resumeWaitPass`, 60 s tick) requeues it when its condition
   is met, with a fixed supervisor-authored prompt and a card-log line.
   First satisfied condition wins.
5. A reply from the operator still resumes at once (`replyPatch`), and clears
   both columns: the tracked wait is spent.

## Validation (park time, in the settle)

A refused field parks the card `needs_you` with a fixed refusal naming the
field and the problem (the `depMissReason` style; ids are not stored). The
agent's own reason is replaced by the refusal.

- `resumeAfter` must parse as ISO 8601: `YYYY-MM-DD` (UTC midnight) or
  date-time with an explicit zone (`Z` or `±HH:MM`). A zoneless date-time is
  refused (the worker's zone is not the board's). The calendar parts must be
  real: a month outside 1-12, a day outside the month's length (leap years
  included), an hour over 23, or a minute or second over 59 is refused, so
  `2026-02-30` never rolls over into March. A time in the past or present is
  valid and resumes at the next tick. A time more than 14 days ahead of the
  settle's clock is refused.
- `resumeWhenDone` must name an existing card in this or another project and
  must not name the reporting card itself. A target already `done` or
  cancelled when the park lands is valid: the pass queues the card at the next
  tick (the cancelled message says the awaited card was cancelled).
- Both fields present: valid; the pass resumes on whichever is satisfied
  first.
- Harmless forms (OTTR-1474): a blank field (`""` or only spaces) counts as
  absent. A `resumeWhenDone` id loses its leading `#` and its surrounding
  spaces. When the exact form names no card, the upper-case form is tried, so
  `#velv-414` and `velv-414` resolve to `VELV-414`. The board stores the
  canonical id. The exact form goes first because legacy hex ids are lower
  case.

## Validation in the turn (OTTR-1474)

The `report_outcome` tool checks the same rules inside the turn, before it
records the outcome. A refusal throws a tool error, so the runner records no
outcome and the agent can correct the field and call the tool again. Only a
`needs_you` call is checked. Incidents: AGEN-159 and CLIP-271 parked on
`resumeAfter: ""`, VELV-415 parked on `resumeWhenDone: "#velv-414"`.

- `resumeAfter`: the tool runs `parseResumeAfter` (`src/resumeWait.ts`, a
  leaf module that the board and the extension share).
- `resumeWhenDone`: the tool asks the board,
  `POST /api/projects/:project/resume-target` with `{ "id": <value> }`. The
  board answers 200 `{ id, project }` with the canonical id, or 404 with the
  `resumeWhenMissReason` text that tells the agent to fix the field. The tool
  refuses a target that is the reporting card itself. The route is read-only
  and admits the turn tokens like the `tasks` route.
- When the board is unreachable or answers in an unknown form, the tool
  records the outcome. The settle check above stays the backstop.

## State

- `tasks.resume_after INTEGER` (epoch ms, null) and
  `tasks.resume_when_done TEXT` (card id, null). New `Task` fields
  `resumeAfter`, `resumeWhenDone`; they ride `TaskCard`/`TaskView` to the wire
  automatically.
- SQLite: two `ProjectStore.addColumn` steps (ALTER-only after every rebuild,
  like `hold_until`; never in `TASKS_DDL`).
- PostgreSQL: one numbered step in `projectMigrations` that runs both
  `ALTER TABLE tasks ADD COLUMN` statements.
- Cleared by: every settle that does not set them (the settle write always
  carries both columns), `replyPatch`, and the deferred post-check park write.
  Supervisor re-parks of an already-parked card keep them (see Risks).

## Settle write path

The settle computes `st.resumeWait = { resumeAfter, resumeWhenDone }` (both
keys always present, null when not set) in a `settleResumeWait` transform that
runs after `settleReportedDeps` and before `parkCardKind`:

- outcome not `needs_you` or final state not a `needs_you` park: both null.
- refusal: both null and the park reason becomes the refusal text.
- valid: the epoch ms and the id.

The wait's origin is a structural declaration plus object identity, never
reason text. Classify's two receipt parks — the `needs_you` receipt and
`askedRule`'s ask park — set `resumeWaitOrigin` on the `Next` they build;
every guard rule's park omits it. `classifyTurnEnd` marks the park as the
wait's only possible home only when that flag is set, `settleResumeWait`
honors the fields only on that exact object, and `planSettleWrite` re-checks
the identity against the settle's final park after every park-replacing step
(the unreadable report park, the kept-files park, the cross-project and
own-project main guards, and `planMergeHolds` with its deferred `holdPark`).
So a guard park can never inherit the wait — not the run-shape guards that
outrank the receipt (provision drift, run limit, approval refusal, death,
background-wait repeat, worker lost, OOM, model restore), not the guards that
replace the park later — and an outcome summary that happens to quote a
guard's fixed reason text cannot forge the wait onto it. An ask park is
classify's own product, so a park that carries an outstanding ask keeps the
wait; the resume spends the ask.

`settledCardState` spreads `st.resumeWait` when the check does not defer the
write; `writePostCheckState` spreads it into the deferred patch. The transform
reads the real clock (`Date.now()`), not `st.now`: `planSettleWrite` stamps
`st.now` after the transform chain runs. Lost-turn and
detached settles never set the fields (a running card always carries null:
the columns are set only on a park, and every leave-from-park clears them).
The store enforces the leave rule (OTTR-1542): a task update that moves
state away from needs_you clears both columns in the one update builder
(`ProjectStore.runTaskUpdate`), so the scattered leave clears are gone.
A re-park that keeps needs_you keeps its columns unless the patch sets
them (the settle writes both on every park, the spent delta bound
clears both). The Back to todo move's reservation is the one
intermediate leave: its restore writes needs_you again and carries the
parked row's wait back, so a refused or failed move keeps the wait.

## Resume pass (supervisor)

`resumeWaitPass(e, t)` runs per task in `projectPasses`, after
`reclassifyPass`. Guards: `state === "needs_you"`, not cancelled, at least one
column set. Fires when:

- `resumeAfter <= now`, or
- the `resumeWhenDone` target resolves (own store first, then
  `PREFIX-n` across projects via `resolveDep`) and is `done`, cancelled, or
  unresolvable (a vanished target counts as satisfied, like `waitingOn`).

Resume = `applyTask` with `replyPatch(t, message, [], "supervisor")`, a card
log line, and `ops.schedule()`. Fixed prompts (supervisor-authored, like
`DEP_HELD_PROMPT`; they do not override the usage-limit start gate):

- time: `Continue this task: its resume time (<ISO>) is over. Continue and report the outcome as usual.`
- done: `The card this turn waited for is done: #<id> <title>. Continue the task and report the outcome as usual.`
- cancelled: `The card this turn waited for was cancelled: #<id> <title>. Continue the task and report the outcome as usual.`

Card log: `supervisor: resume time over — resumed`,
`supervisor: resumed — awaited card #<id> done`,
`supervisor: resumed — awaited card #<id> was cancelled`.

## Drawer and board report

- Drawer (`DrawerWaiting`): when the card is `needs_you` and a column is set,
  show one hint line under the reason: the resume time, or the awaited card id
  with its title when resolvable from the card index.
- Board report script (`.agents/skills/check-ottr-board/scripts/board-report.ts`):
  the `Card` type gains both fields; `needsYouVerdict` reports a tracked wait
  with verdict `waits` and note `resumes after <ISO>` / `resumes when #<id> is
  done`. The legacy text-match note changes to name the truth: a reason that
  only names a condition has no tracked auto-resume. Change SKILL.md step 3's
  verdict table in the same commit as the script.

## Prompt wording (hard stop item — approved by the user's note "Approve the draft as written")

Tool schema describes (exact draft):

- `resumeAfter`: "needs_you only: ISO 8601 time (at most 14 days ahead) when the board should resume this parked card on its own — for example a date a park waits for. The board stores it as tracked state and queues the card with a fixed resume message when the time is over. A past time resumes at the next tick. Without it, a reason that only names a date never resumes."
- `resumeWhenDone`: "needs_you only: id of a card in this or another project whose done state releases this park. The board queues this card with a fixed resume message when that card reaches done or is cancelled. A card already done or cancelled when the park lands queues at the next tick."

`src/prompts.ts` work prompt, one added sentence after the report_outcome
sentence: "A needs_you park may carry resumeAfter (ISO 8601 time, at most 14 days ahead) or resumeWhenDone (a card id): the board tracks the wait and queues the card itself when the time is over or that card is done."

## Acceptance checks

Sequence tests with the real store, each failing before the change:

1. A park whose `resumeAfter` is in the past queues at the next supervisor
   tick (fixed prompt, log line, columns cleared).
2. A park whose `resumeAfter` is in the future stays `needs_you` through a
   tick before the time, then queues at a tick after it.
3. A park with `resumeWhenDone` stays parked until the target card reaches
   `done`, then queues with the done message.
4. A park whose target is already `done` (or cancelled) at park time queues at
   the next tick with the matching message.
5. An invalid (zoneless, unparseable, impossible calendar date) or
   more-than-14-days-ahead `resumeAfter` is refused: the card parks on the
   refusal, no column is stored.
6. A `resumeWhenDone` that names an unknown card or the card itself is
   refused.
7. A reason text that only quotes a date (no fields) parks and never resumes:
   ticks do not requeue it.
8. A reply from the operator queues the parked card at once and clears the
   columns.
9. A guard that replaces the outcome park (the own-project main guard's ask,
   kept files, a merge hold) leaves both columns null: the final park is not
   the agent's wait, and no tick queues over the guard question.
10. An ask park (the ask tool ran, `askedRule` parks) keeps the wait: the
    columns store and the ask stays until the resume spends it.
11. An outcome whose summary text equals a guard's fixed park reason (the
    merge-hold mismatch text) cannot carry the wait onto the guard park: the
    columns stay null when the merge guard replaces the park.
12. Every classify guard rule that outranks the receipt keeps its park
    wait-free: provision drift, a run-limit stop, a refused approval, a death
    exit, a repeated background wait, a lost worker, an OOM repeat, and a
    failed model-restore retry all park needs_you with both columns null —
    only a park that declares receipt origin may carry the wait.

## Non-goals

- No parse of free text in reasons. No new npm dependency. No prompt-gate
  change (supervisor-authored resume prompts keep today's gate behavior).
- No auto-resume of `idle` or `queued` cards; the pass acts only on
  `needs_you`.

## Alternatives considered

- Parse the date out of the reason text: rejected; the task forbids it and
  quoted dates would fire on mentions, not intent.
- Reuse `holdUntil` on a needs_you card: rejected; the picker only checks
  `holdUntil` on `queued` cards, so the park would need a state change to
  queue and the operator would lose the parked-card surface.
- Resume in the 5 s dispatch pass instead of the 60 s supervisor tick:
  rejected; dispatch is per-project queue work, the supervisor owns card
  sweeps, and a 60 s worst case delay matches the task ("queues when the time
  is over").

## Risks

- A supervisor pass that re-parks an already-parked card (PR feedback,
  stale asks) keeps a stale wait, and the card resumes when the old
  condition fires. Rare (passes park running or merging cards), benign (the
  resume prompt says continue; the agent re-reports), and the same residual
  the reason-text world had, minus the silent never-resume.
- The 14-day cap uses the settle host's clock; a worker clock skew cannot
  inflate it (validation reads the server's clock only).

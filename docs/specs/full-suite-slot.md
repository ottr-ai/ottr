# One heavy-gate slot per host (OTTR-1387)

Spec status: draft for implementation on this card. The measured table fills in
during this card's verification runs.

## Why

On 2026-11-30 six ottr cards parked `needs_you` within the same window, each
naming the others' suites ("Suites still run for OTTR-1369, OTTR-1362, and
OTTR-1353", "two sibling bun test suites are running right now"). Each turn
followed the AGENTS.md load rule: check `uptime` and `pgrep`, defer the full
suite while a sibling runs, bound the deferral to two checks ten minutes apart,
then stop. With more than two heavy cards on one host, every card sees the
others and all of them stop. A mutation gate of another project (ALAT-260) held
the load at 11 to 27 for hours, so "quiet" never came. The same class cost
OTTR-1360 a day: the operator had to stop ALAT-260 by hand so a suite could
run. The operator then ran the six cards in series by hand, watching a process
list.

The board already owns the host: it dispatches every turn, knows every run, and
holds the merge slots and the microVM pool. The heavy-gate slot belongs there,
next to them.

## Terms

- Heavy gate: the full `bun test` suite, and every Stryker mutation run
  (`bun run test:mutation`, `bun run test:mutation:delta`). `bun run check`,
  `tsc`, `biome`, and the focused test files of a normal turn are not heavy
  gates.
- Gate slot: one per board host. The board server owns it. It is global across
  projects, because the workers of every project share the host's CPU, memory,
  and temp disk. A second worker host is out of scope; the store keeps a `host`
  column so a later board can key slots by host.
- Holder: the (project, task, turn) triple that acquired the slot and has not
  released it.
- Waiter: a card that waits for the slot. Two wait shapes:
  - live poll: the card's turn is running and its `gate_slot` tool call
    long-polls the server inside a bounded request;
  - board queue: the turn's wait budget is spent, the card is queued with a
    hold, and no live turn waits.

## Decision: one slot, both classes, FIFO

The suite and the mutation runs share one slot per host; the measured numbers
and the class rationale are in "Measured numbers" and "Class decision" below.
The rule is mutual exclusion: while any heavy gate holds the slot, every other
heavy-gate acquire waits, in first-requested order, regardless of class. One
shared slot makes the AGENTS.md deferral rule automatic and FIFO-fair.

## Behavior

### Who calls the slot tool

Every turn that runs a heavy gate: a work turn before its step-3 suite, a merge
turn before its re-run gates, a review or release turn before its suite and
mutation gate. The call wraps the turn's heavy gates: acquire before the first
one, release after the last one. The turn settle releases the slot anyway, so a
skipped explicit release cannot leak the slot.

### The turn-side tool

A tracker extension tool, `gate_slot`, next to `create_task` and `sandbox_run`
in `extension/tracker.ts`. It works on worker turns, microVM turns, and local
turns, because it rides the same board HTTP channel those tools use. The
request carries the turn's `x-run-token`; the server resolves the project,
card, and turn from that token grant (`runTokens.issue({project, taskId})` at
claim time), never from client-named fields.

```
gate_slot { action: "acquire", class: "suite" | "mutation", budgetSeconds?: 2400, waitSeconds?: 240 }
gate_slot { action: "release" }
gate_slot { action: "status" }
```

- `acquire`: the tool loops over `POST /api/gate-slot/acquire`. The first
  request is a probe with `waitMs` 0 (OTTR-1499): it takes a free slot or
  returns the queue position and the drain estimate at once, and it costs
  nothing against the budget. Each later request long-polls at most
  `waitSeconds` (default and cap 240). The step holds
  under Bun's 300-second idle fetch cut (Bun closes a fetch socket after 300
  seconds without bytes, and a long poll sends no bytes), and the client sets
  no idle cut of its own (`longWaitFetchInit`, OTTR-1432). On `granted` the
  tool returns `gate slot granted (class <class>)`. On `queued` it returns the
  position as its progress text and loops, never with an unbounded call. When
  the total wait crosses `budgetSeconds` (default 2400) without a grant, the
  tool POSTs `POST /api/gate-slot/queue` (stamps the board-queue hold,
  idempotent) and returns the marker text `GATE_SLOT_WAIT position=<n>` with a
  note that the card is queued and must report status `needs_you`, a one-line
  summary, and details that start with that marker line (OTTR-1449 and
  OTTR-1570: `report_outcome` has no `reason` field, so the contract names the
  fields that exist, all three of them).
- Early park (OTTR-1494): a queued answer also carries `drainEstimateMs`, the
  board's estimate of the wait until the waiter can start. One small ordered
  simulation produces it (OTTR-1699 operator decision): the input is the
  classes of the holders and of the queue rows before the waiter, in their
  order, the unit count, and each class's mean duration over its last
  `GATE_DURATION_WINDOW` (10) released gates, floored at
  `GATE_DRAIN_FLOOR_MS` (600 s) per gate. Every unit keeps one end time, all
  starting at 0; a suite takes the unit that is free first and adds the suite
  mean; a mutation starts when all units are free, and all units end together
  after the mutation mean; a waiting suite reads the smallest end time, a
  waiting mutation the largest. Every mix gets an estimate, at one unit too.
  The constants live in `src/gateSlot.ts`. Only gates that ended with a
  release count; the holder's in-progress time does not. The history is in
  memory, so after a board restart the estimate uses the floor. After the
  probe and after each step, when the estimate is larger than the budget that
  is left, the tool stamps the board-queue hold and returns the same
  `GATE_SLOT_WAIT` marker at once, so a deep queue parks in seconds, not
  after a 240 s step. When the estimate fits, the tool keeps the poll until
  it gets the slot or the budget ends.
- Open-job park refusal (OTTR-1669): the park tells the turn to end at once,
  and a one-shot run's exit kills its own background jobs and subagents and
  loses their results. So at the park decision (the budget is spent, or the
  queue is undrainable), the tool reads the session's async-job snapshot
  (`ctx.getAsyncJobSnapshot` on omp's extension context) at both dispatch
  points: before the hold stamp, and again after the stamp's answer arrives,
  because omp runs tool calls in parallel and a task in the same batch can
  start a job while the stamp request runs. When the session still runs a job,
  or a finished job's result is undelivered (`delivery.pendingJobIds`, which
  omp counts in `delivery.queued` too, so the ids are the count), the tool
  refuses: it returns an error text that names the open jobs and returns no
  marker. The turn never ends; the agent waits for the jobs in the foreground
  (the `wait` tool) and runs `acquire` again. A session without a snapshot
  (older omp, no job manager) or with an empty snapshot parks as before, and
  the board's `backgroundWaitRule` stays the backstop for a turn
  that ends with open jobs anyway.
  Accepted limits (OTTR-1669 operator decision, 2027-01-01): a job that starts
  in the same parallel tool call as the queue request is not seen by the
  guard's reads, so the park can end the run with that job open; and the
  acceptance tests read the session's job snapshot, not a live omp turn's real
  job reporting.

  Every non-marker park answer first leaves the queue
  (`POST /api/gate-slot/leave-queue`, best effort): the acquire loop's poll
  row, or the stamp's queue row, would otherwise sit at the queue head and
  block other turns from a free slot until this turn retries or ends. The
  route walls on the run token, binds the grant's turn, and refuses a
  predecessor (`409`) like the acquire route; the store delete is
  turn-exact and any mode, so a replacement turn's row and the holder row
  survive, and the queue advance runs when a row went away. A failed cleanup
  rides the refusal text as a note, and the turn-end sweep owns the row.

  Options recorded: (1) this refusal, chosen — the extension can see the
  session's jobs, so one guard closes the class with no board change.
  (2) Keep the finished review result for the restarted turn — rejected: the
  result lives in the one-shot run's memory and dies with the run, so the board
  could only re-run the review after every park; the cost repeats and the
  park/restart loop still repeats with it.
- Each loop returns one progress line, so a waiting turn never looks idle to
  the supervisor's stale pass (30-minute idle threshold; 240-second requests
  stay far below it). A normal turn has no wall-clock kill; the loop's own
  budget is the only bound.
- The supervisor's stale pass never asks to stop a turn inside a live,
  bounded acquire wait (OTTR-1448). Before it files the ask, the pass reads
  the global store's view (`ops.gateSlotView`) and skips a card whose
  unclaimed poll reservation names its project, card and open turn and is
  younger than the acquire bound (`GATE_WAIT_BOUND_MS`: the tool's default
  budget 2400 s plus one 240 s step; `liveGateWaitRow` in `src/gateSlot.ts`).
  The queue row and the run's child stay intact. An expired wait, a
  queue-mode row, a reservation of an older turn, another project's same-id
  card, a granted slot, and an unreachable store all fall through to the
  normal diagnosis, so real stalls still ask (docs/specs/
  stale-turn-recovery.md "Detection").
- `leave-queue`: `POST /api/gate-slot/leave-queue`. The park refusal's
  cleanup (above): answers `{left:true}` when the caller's own waiter row
  went, `{left:false}` when none matched.
- `release`: idempotent `POST /api/gate-slot/release`. Returns the freed or
  not-holder state; the turn settle releases the slot anyway, so a skipped
  release cannot leak the slot.
- `status`: returns the holder and the queue, for logs.

The turn that receives `GATE_SLOT_WAIT` reports `needs_you` with that marker
line at the start of `details` (the prompt's "reason text"; the summary stays
human text). The classifier maps that outcome to a queued card (below). The
turn does not ask a question.

### Server routes

- `POST /api/gate-slot/acquire` — body `{class, waitMs}`; the run-token grant
  supplies project, task, and turn. Answers `{status:"granted"}` at once or
  after a wake; answers `{status:"queued", position, drainEstimateMs}` when `waitMs` elapsed
  without a grant — the estimate always rides, for every mix of classes ahead
  (OTTR-1699 operator decision). When the estimate's state read fails, the
  answer is the stored place without the estimate, never a 500. A turn that
  holds a suite slot and asks for the class mutation answers 409 with the
  refusal text, and the store writes nothing. The waiter row is written
  before the wait, so a client that dies mid-wait keeps its place.
- `POST /api/gate-slot/queue` — body `{class}`. Stamps the board-queue hold and
  upserts the waiter row. Idempotent.
- `POST /api/gate-slot/release` — no body fields; the grant's turn is the
  caller. Frees the slot when the caller's turn is the holder; then runs the
  grant step. Idempotent.
- `GET /api/gate-slot` — `{holder, queue}` for logs and the card drawer.

Turn identity and authentication ride the per-run token wall the sandbox and
sync-gate routes already use: `deps.runTokens.check(req.headers.get("x-run-token"))`
returns the `{project, taskId}` grant, and the route rejects requests without a
valid grant (401/403 like the sibling routes).

### Grant and queue order

Waiters are ordered by their oldest `requested_at` per (project, task). One
card per freed slot.

Acquire grants only when the slot is free and the requester is the queue head:
either no waiter rows exist, or the requester's own row is the oldest and
carries a fresh claim. This closes the jump-in window between a release and the
started card's first acquire.

Release runs one transaction, then wakes:

1. Free the slot.
2. Take the head waiter row.
3. A live-poll waiter: remove its row, wake its request with `granted`, set the
   holder to it.
4. A board-queue waiter (no live request): keep its row with a claim stamp,
   clear its hold, and let the scheduler start it; its first acquire then
   grants immediately.
5. No waiter: done, the slot stays free.

### The board-queue fallback never parks

- Classifier rule (between `approvalRefusedRule` and `askedRule` in
  `CLASSIFY_RULES`, src/runner.ts): a `needs_you` outcome whose reason
  starts with the `GATE_SLOT_WAIT` marker maps to base stage + `queued`, a
  stamped hold (`hold_kind = 'gate-slot'`, `holdUntil` refreshed by the tick
  while the unclaimed row exists), and the reason `waiting for the host gate
  slot (position N)`. No question, no `asked` field. The card renders through
  the existing queued-card hold display.
- OTTR-1449 marker fields and authority: the marker rides `question` (the
  pinned machine form) or the start of `details` (the tool contract's field).
  Either field makes the outcome a CANDIDATE only. The settle
  (`planGateSlotBound`, src/turn.ts) verifies the board's own reservation
  before the card queues: a holder or queue row whose `(project, task, turn)`
  names the settling run. A candidate without it is forged text (a quoted
  marker, a stale run's report, another project's card with the same id): it
  parks `needs_you` with a reason that never starts with the marker, so the
  hold stamp's plain-park branch clears a spent hold and the restart count
  starts fresh; the report's own text stays on the turn row. A genuine ask
  (the ask tool ran) and a non-marker question in the report's `question`
  field both outrank the details form: askedRule parks on the ask, the
  generic receipt park surfaces the question, so a human signal is never
  swallowed by the wait. The question form IS the marker and outranks an
  ask, as before.
  A missing gate wiring or a view read fault preserves the queued Next (the
  liveness rule: unknown is not dead), and the restart bound still caps the
  loop. The maximum restart count and the queue order stay unchanged.
- OTTR-1482 free-text gate wait: a `needs_you` report without the marker is
  a candidate too when the board holds a queue row (poll or board-queue mode)
  for the exact `(project, task, turn)` of the settling run. The row exists
  only when the turn's last acquire answered a queue position, because a
  grant deletes the row. This form yields like the details form to an ask
  and to a report question. It also yields to a tracked wait in the report
  (`dependsOn`, `resumeAfter`, `resumeWhenDone`). When the card queues, the
  settle changes a poll row to a board-queue row and keeps its
  `requested_at`, so the card keeps its place after its turn ends.
- `pickRunnable` keeps its existing `holdUntil` check; no new scheduler rule.
- `releaseUsageHolds` and the provider-hold paths ignore rows whose
  `hold_kind` is `'gate-slot'`.
- When the slot frees, the release clears the head held card's hold; the next
  scheduler tick starts it; its first acquire grants.
- A message of a person ends the wait (2027-01-02). The tick drops the queue row
  and the hold, so the next turn starts and reads the message. It asks again when
  it still needs the slot. A message of only "." keeps the wait.

### Identity, liveness, and sweeps (design v2, operator direction 2026-12-01)

The slot names its holder and every waiter by the run identity the board
already tracks: the `(project, task, turn)` triple, where `turn` is the turn
row id. Liveness is resolved only by the service layer
(`src/gateSlot.ts`), in small batches, OUTSIDE any global-store transaction;
the store's transactions never await another store (a global-transaction
project read deadlocks against a settle's own project transaction). Every
service read sweeps first: entries whose run is not live are deleted
(waiters) or freed (holder) by one small global transaction of pure deletes.
Liveness is MODE-AWARE, and the mode decides the rule:

- A holder or poll entry is a live run: it stays while its turn is the task's
  open turn.
- A queue entry is an INTENTIONAL wait without a live turn (the card ended its
  turn into the board queue): it stays while its card is queued and
  uncancelled. Mode-blind turn liveness would delete a waiting card's
  reservation, orphan its hold, and let a newcomer jump the FIFO.
- A read FAULT is unknown, and unknown preserves: the resolver is
  three-valued (live / dead / unknown), and only a definite negative sweeps.
  Sweeping on a fault freed a live holder while its turn stayed open (the
  fail-open-liveness blocker); a preserved entry is bounded by the claim
  expiry and retried by the tick, and a preserved-but-dead entry self-heals
  through its card's own restart and acquire.

A race between a liveness snapshot and a commit self-heals, because every
settle path releases by exact turn id — and the sweep itself is
commit-validated: `gateSlotSweep` re-reads each named row inside its
transaction and deletes only when the row's current turn AND mode still match
the judged shape. A row that transitioned while the liveness reads ran (a
poll row that stamped itself to queue-mode, or one whose turn a restart
refreshed) is skipped, and the next read re-judges its current shape.

The gate-slot POSTs accept two caller credentials, and both bind the caller to
ONE turn at issue: this run's token (classic worker and local turns) and this
turn's VM grant (a microVM turn holds no boot token, so its VM token rides
x-board-token). The handlers take the caller's identity turn from the grant —
never from the card's current open turn — so a predecessor run can neither
acquire-grant nor release against its replacement's holder. Every handler
adds the fail-safe live-turn edge: the grant's bound turn must still be the
card's open turn. A predecessor holding an unrevoked classic token is no
longer the card's live run — acquire and queue answer 409 (this run is no
longer the card's live turn) and release answers freed:false, all before any
store work. When NO open turn exists the release may still clean its own dead
holder (the settle's shape). A grant whose turn was never bound cannot prove
identity: classic credentials answer 403 (acquire, queue) and freed:false
(release); a VM credential binds on FIRST USE to the card's current open
turn — safe because a VM token is revoked per card at every settle, so an
issued, unrevoked, unbound VM grant can only belong to the card's live
dispatch. The status action rides the same grant-bound POST channel
(`POST /api/gate-slot/status`); read-only, any valid grant may see the holder
and the queue. MicroVM turns take the slot like every other turn.

### Death, end, restart

- Every settle path releases the slot by exact run identity — the release
  matches holder, project, task, AND turn, so a replacement turn's slot is
  never freed by its predecessor's late settle or belt: the settle
  transaction for ordinary ends, the killed-run settle, the tracker-error
  settle (`settleTurnError`), the detached-run stop, the lost-run sweep
  (`settleLostTurn`), and boot recovery (`recoverRestarted`). The
  `releaseRunClaim` belt releases again after every run with the same turn
  identity. A belt release without a known turn id skips (it cannot identify
  the holder). Cancel is terminal for the card: it drops the queue rows and
  releases the holder of the task regardless of turn (the cancellation latch
  blocks any replacement turn).
- The lost-run sweep frees the slot of a holder whose turn is dead:
  `sweepLostTurns` detects the dead run and `settleLostTurn` settles it; the
  release joins the settle. Boot recovery (`recoverRestarted`) frees holders
  whose turn is not live, before the first schedule.
- A waiter whose turn dies keeps its queue row and its place (oldest
  `requested_at`) only until the next read: every service read sweeps first,
  and a swept entry's run is not live, so its row is deleted. A restarted
  card's re-acquire upserts its row with the new turn id, keeping the oldest
  `requested_at`, so the place survives the restart with a current identity.
  The upsert refreshes the row's turn id only forward (turn ids are per-task
  autoincrements, so a turn below the row's current one is a superseded
  predecessor): a stale hand's whole update is a no-op, and a stale acquire
  never grants over a head row naming a higher turn. Without this guard a
  predecessor's late long-poll rewrote the reservation under the dead turn,
  which the next sweep deleted (the stale-run-queue-overwrite blocker,
  OTTR-1414). The acquire loop also re-checks its caller's liveness on every
  attempt and returns without acquiring once its turn is no longer the
  card's open turn; a liveness read fault keeps polling, and the store's
  turn guard stays the fail-safe.
- Release frees only; it never promotes inside a transaction. The queue
  advances by two self-healing paths: a live poll waiter's own next poll
  acquires (its row is the head, the slot is free), and the tick's queue pass
  claims the head queue-mode waiter whose task is still queued, clears its
  hold, and kicks the scheduler — one card per freed slot. A claim that
  expires (the claimed card never started) leaves the row unclaimed, and the
  same queue pass re-claims it or the restarted card's own acquire grants it;
  neither path can stall.
- A claim older than 10 minutes whose card is not preparing or running is
  dropped by the minute supervisor pass; the card keeps waiting with its
  original place.
- Loop bound: a card that reaches the board-queue fallback three times in a
  row (its `hold_attempts` count under `hold_kind='gate-slot'` grows each
  time, cleared by any turn that ends another way) parks `needs_you` with the
  holder named in the reason. A grant that the settling turn's own run
  recorded restarts the count (OTTR-1492, docs/specs/gate-slot-grant-reset.md):
  a run that took the slot, ran its gate, and queued for the next class did
  not see a jam. A slot that never frees after three restarts is
  a jam an operator must see; the stale-turn supervisor owns a merely hung
  holder turn before that.

## Store

The slot lives in the global store (SQLite `.tasks/tracker.db`, the
`GlobalStore`; the PostgreSQL global schema), because the slot is per host
across projects. The PostgreSQL global side gains one ordered migration step in
the global migration list; the SQLite side gains the tables in the global DDL
with an ordered convergence check, the same pattern the project store uses.
The parity comparator excludes `learnings`, `sqlite_sequence`,
`project_registry`, and `schema_migrations`; the two new tables exist on both
sides, so the comparison stays green.

```sql
CREATE TABLE IF NOT EXISTS gate_slots (
  id TEXT PRIMARY KEY,
  holder_project TEXT, holder_task TEXT, holder_turn TEXT, holder_class TEXT,
  acquired_at INTEGER, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS gate_slot_queue (
  slot_id TEXT NOT NULL, project TEXT NOT NULL, task_id TEXT NOT NULL,
  turn_id TEXT, class TEXT NOT NULL,
  requested_at INTEGER NOT NULL, claimed_at INTEGER,
  PRIMARY KEY (slot_id, project, task_id)
);
```

The project store gains one column, `tasks.hold_kind TEXT` (nullable): null is
a legacy usage, provider, or VM hold; `'gate-slot'` is this spec's hold. Every
application schema change ships both migration paths: the SQLite ordered
convergence in the store open path, and one numbered PostgreSQL migration step
that commits its DDL and schema-version record atomically. The fresh `CREATE
TABLE` text gains the column and the two tables. The shared parity test that
compares fresh SQLite and PostgreSQL table and column sets covers the new
tables and column. OTTR-1492 later adds `tasks.gate_slot_grant_turn`
(nullable) with the same dual migration paths; it records the turn whose run
the slot granted, and docs/specs/gate-slot-grant-reset.md holds its contract.

The per-holder rebuild (send-back 3) ships with two proofs: the SQLite open
path rebuilds a live pre-1552 database and carries its holder and queue rows
(src/gateSlot.test.ts "a pre-1552 database rebuilds with its holder and queue
carried"), and a LIVE PostgreSQL test upgrades a real database that contains a
holder row and asserts the row survives the numbered steps
(src/postgresStore.test.ts "PostgreSQL carries a live pre-1552 holder through
the rebuild migration"; it runs wherever the PostgreSQL fixture is configured,
as the other live PG tests do, and skips without one). The SQL-order probe in
src/postgresSchema.test.ts binds the copy statement between the create and the
drop for containers with no server.

## Measured numbers

All runs on the final tree of this card, one host, quiet otherwise, full suite
green every time:

| run | context | wall |
| --- | --- | --- |
| suite alone, run 1 | no other heavy process | 727 s (9427 pass / 0 fail) |
| suite alone, run 2 | no other heavy process | 605 s (9427 pass / 0 fail) |
| suite beside active mutation workers | a real Stryker run over `src/globalStore.ts` + a `src/store.ts` slice, 1004 mutants, 12 test runners, active for the suite's first ~13 of 16.3 min | 979 s (9427 pass / 0 fail) |

The beside-run's suite is 35% to 62% slower than the two alone runs. An
earlier "no measurable degradation" claim on this card was invalid: its
mutation side died in Stryker's dry run before any mutant executed, so no
workers overlapped that suite. Two alone runs are a thin variance base; the
numbers above are single runs each, reported as measured.

A scoped Stryker run over the gate-slot store code alone (no suite running)
scored 98.46 with 130 mutants, 0 survived. The overlap run's own score (72.41
under break 76, exit 1) is invalid as a gate verdict: host contention produced
timeouts and survivors, which is itself evidence that mutation gates must not
share the host. The delta-gate dry-run crash of the first measurement attempt
reproduces solo on a clean origin/main checkout and is filed as OTTR-1399.

| record | value |
| --- | --- |
| full mutation run | 3–4.5 h per release review (OTTR-213/314/345) |
| Stryker memory | 12 slots ≈ 4222 MiB; one slot ≈ 300 MiB |
| ALAT-260 mutation run on this host | load 11–27 for hours (2026-11-30) |

## Class decision (with the numbers)

The measured overlap confirms the rule: beside active mutation workers the
suite ran 35% to 62% slower, and a full mutation run holds 12 runners for 3 to
4.5 hours (OTTR-213/314/345), held this host at load 11 to 27 for hours
(ALAT-260), and costs about 300 MiB per Stryker slot. The suite is
timing-sensitive (OTTR-1029 measured 4.4x slowdown from tmp contention alone).
Mutual exclusion on one shared slot, both classes, FIFO by request time: one
queue, no second tuning knob, and the recorded failures (OTTR-1360, the six
parked cards) cannot recur.

## Prompt wording (owner-approved 2026-11-30)

`src/prompts.ts` carries two constants, `GATE_SLOT_RULE` and
`GATE_SLOT_REVIEW_RULE`, inserted exactly as follows:

- `workPrompt()` and the work branch of `replyPrompt()` get
  `GATE_SLOT_RULE`: "Before a full \`bun test\` suite or a \`bun run
  test:mutation*\` run, take the host gate slot with the \`gate_slot\` tracker
  tool: acquire before the run, release after it. When it returns
  \`GATE_SLOT_WAIT\`, end the turn and put that marker line as the whole
  \`needs_you\` reason text, with no question: the board queues the card and
  restarts it when the slot frees."
- `reviewBody()` (both the review and the release kind) gets
  `GATE_SLOT_REVIEW_RULE` after the architecture sentence: "The full suite and
  any \`bun run test:mutation*\` run take the host gate slot with the
  \`gate_slot\` tool: acquire before the run, release after it; on
  \`GATE_SLOT_WAIT\` end the turn with that marker as the needs_you reason
  (the board queues the card)."

The turn-facing rule text also lives in the ottr AGENTS.md (agent-data card
AGEN-230, filed from this turn). Draft for the agent-data step-3 bullet:

> Before a heavy gate (the full `bun test` suite, or any `bun run
> test:mutation*`), take the host gate slot with the tracker tool:
> `gate_slot { action: "acquire", class: "suite" }` (class `"mutation"` for
> mutation runs). While it reports queue positions, keep waiting; it never
> runs unbounded. When it returns `GATE_SLOT_WAIT position=<n>`, end the
> turn: report `needs_you` with that marker line as the reason text and no
> question — the board queues the card and restarts it when the slot frees.
> After the turn's last heavy gate, call
> `gate_slot { action: "release" }`. The turn settle releases the slot even
> without the release call.

`src/prompts.ts` wording: decided and landed as above (the owner approved the
work + reply + review/release insertions on 2026-11-30; hard stop 3 is
satisfied).

## Acceptance

1. Sequence test with the real store that fails before the change: three cards
   ask for the slot at once; the grants serialize one after another in request
   order; no card ends in `needs_you`.
2. A test that a dead turn frees the slot: the holder's turn dies through the
   real lost-run sweep; the slot frees and the head waiter proceeds.
3. Queue-mode end-to-end: a budget-exhausted turn ends with the marker
   outcome; the card lands `queued` with a `gate-slot` hold, never
   `needs_you`; the slot frees; the hold clears; the scheduler starts the
   card; its acquire grants.
4. Sequence tests for the new state on every existing path that acts on it:
   settle of the holder releases; cancel of the holder releases; boot with a
   dead holder frees; a stale claim is reaped; `releaseUsageHolds` leaves
   `gate-slot` holds alone; a second acquire while the slot is held is denied
   and queued (fault drill, the guard observed red).
5. Interleaving census: concurrent acquires serialize; release races a death;
   cancel races an acquire; two board-queue cards keep FIFO order; a claimed
   head that never starts lets the next waiter pass after the claim expires.
6. Migration parity: fresh SQLite and fresh PostgreSQL stores expose the same
   application table and column sets, including the two new tables and
   `tasks.hold_kind`.
7. The ready report names the measured suite times.

## Non-goals

- Faster tests; a second worker host; cross-host slot federation.
- Changing what the gates run, or any threshold or mutate set.
- Removing the per-worker Stryker lock (it stays; the slot sits above it).
- UI work: the hold reason renders through the existing queued-card reason.
- Provider quota handling (usage holds) — unchanged.

## Alternatives considered

- Per-project slots (each project's own store): rejected — ALAT-260 versus
  OTTR-1360 is exactly the cross-project case; per-project slots would not
  have prevented it.
- A host file lock, like the Stryker lock: rejected — FIFO fairness, the board
  queue, death detection, and board visibility all need the server; worker
  sandboxes do not share one host tmp dir.
- Two slots, one per class: rejected by the numbers above — the suite is
  timing-sensitive, and sharing the host with a Stryker run is the recorded
  failure.
- Mutation runs bypass the slot: rejected — they are the heaviest host load;
  today's AGENTS.md rule already defers suites while they run. The slot turns
  that manual rule into an automatic queue.
- A new omp harness tool: rejected — ottr does not own the omp tool set; the
  board owns the routes and the repo CLI.

## Risks

- A turn that dies while polling (budget kill, OOM) takes today's death path
  and parks. The acquire budget must fit the turn's remaining wall clock; the
  agent-data card says how to size it. Residual: a crashed waiter parks, the
  same as any crashed turn today.
- The queue is advisory to the agent layer: a turn that skips the tool runs
  its gate without the slot, as today. The AGENTS.md change and the prompts
  pointer are the enforcement; the slot cannot physically stop a `bun test`
  process.
- The grant path trusts the board's own turn liveness reads; a worker whose
  run entry is missing frees the slot at boot, which can double-grant after an
  unclean restart where a suite survives its run entry. Accepted: the same
  window exists for every lost-run recovery today, and the gates themselves
  detect flaky timing failures.

## Detailed Implementation Plan

- `src/gateSlot.ts` (new): types, the `GATE_SLOT_WAIT` marker constant, and the
  pure grant/queue/release decision helpers over store rows.
- Global store (`src/store.ts`): the two tables in the global DDL and the
  ordered convergence; transactional `gateSlotAcquire`, `gateSlotQueue`,
  `gateSlotRelease`, `gateSlotStatus` methods; the PostgreSQL global migration
  step in `src/postgresSchema.ts`; parity test update in
  `src/postgresStore.test.ts`.
- Project store: `tasks.hold_kind` in the DDL, `TaskRow`, `TaskPatch`, and the
  additive column convergence; the PostgreSQL project migration step gains the
  column.
- `src/app.ts`: the four routes behind the run-token wall; the settle hook
  (release on turn end); the cancel hook; boot reconciliation wiring.
- `src/turn.ts`: `settleLostTurn` and the lost sweep free a dead holder's
  slot; the tick stamp pass refreshes `holdUntil` on unclaimed queue rows (next
  to the VM hold stamp pass); the claim-reap in the minute pass; the mark-side
  `hold_attempts` handling for the loop bound.
- `src/runner.ts`: the `GATE_SLOT_WAIT` classify rule between
  `approvalRefusedRule` and `askedRule`.
- `extension/tracker.ts`: the `gate_slot` tool (acquire, release, status) with
  its loop and the `x-run-token` channel.
- Tests: `src/gateSlot.test.ts` (unit + property), store sequence tests,
  route tests, classify test, `extension/tracker.test.ts` tool tests, parity
  migration test.
- Docs: this spec; README paragraph on the gate slot; the agent-data card for
  the AGENTS.md rule.

## Second suite slot setting (OTTR-1552, measured 2026-12-29)

This section supersedes the single-suite-slot parts of "Decision: one slot,
both classes, FIFO" above. The classes stay mutually exclusive; the suite
class gains a capacity setting.

### Send-back premise (2026-12-30, rounds 2 and 3)

Round 3 re-tested the round-2 premise and broke it: the displacement
mechanism and the special-cased class-switch answers were new grant paths
and new answer kinds on top of the base contract, and they carried FIFO
bypasses (a replacement jumping a mutation head, a delayed mid-turn
acquire destroying a newer reservation), a rank undercount, and two
weakened property models. The standing premise for every remaining change
is: the base (pre-OTTR-1552) contract is restored verbatim wherever the
base had one behavior — a holder's re-acquire is granted with its row
kept, the queue branch is byte-identical — and multi-holder capacity is
added ONLY where the base had none (the eligibility arithmetic, the
capacity setting and its claim-flight guard, the additive estimate
extension). No new answer kinds, no new grant paths, no bypasses. OTTR-1699's
operator decision (2027-01-01) replaces the in-place class switch with a
refusal — no write, a 409 route answer — which adds no grant path, and
replaces the additive estimate with one ordered simulation.

### Send-back 2 (superseded premise, kept for the record)

The fixes of the first two rounds shared one premise: per-instance guards
inside the existing acquire, claim, and estimate shapes suffice, and
measurement gaps need better documentation. The second check broke that
premise: three new siblings appeared in the same shapes (a mutation
holder's downgrade swap, a stale predecessor's second row, a post-grant
read), and two of the round-two tests did not bind their fixes. The
premise is replaced by one state rule instead of more per-instance
guards: a held row never changes class except by a release (a downgrade
request queues), a grant leaves exactly one row per card (same-card
lower-turn rows are displaced), a granted answer performs no further
read, and every read a consumer acts on comes from one transaction. The
measurement blockers are not documentation-fixable either: the
two-container trial needs the host (the appendix below), and the two
unresolved reds need the user decision the card names.

### Measurement environment and limits

Host: 24 CPUs (affinity 0-23), worker container cgroup 12 GiB, fresh TMPDIR
per run, ambient load recorded before each run and sampled every 5 s. Full
suite: 10757 tests across 250 files. Both runs of a pair started inside ONE
worker container: they shared the container's 12 GiB cgroup limit and its
home volume. Production pairs run in two worker containers with separate
memory limits; compose mounts the home volumes shared, so only the memory
shape gets a separate cap. The container allows no docker socket and no
cgroup delegation, so the two-container shape could not be measured from
inside; the host-run appendix below gives the operator the exact trial.
CPU and load numbers are host-wide and carry over. The shared home matters
for trial 1 below: the guard watches a home that production workers share,
so the trial-1 class stays possible in production.

### Round one: two suites, and suites beside a half-run chain

| run | context | suite wall | other wall | load before | peak 1m load | peak proc RSS | cgroup counter peak | red |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| baseline | ottr suite alone | 1024 s | — | 2.33 | 5.04 | 1.14 GiB (1197244 KiB) | 12.00 GiB (12582912 KiB, the cap) | 0 fail |
| pair A1 | ottr suite + ottr suite | 1360 s / 1353 s | — | 10.10 | 13.36 | 1.87 GiB (1963224 KiB) | — | 1 fail (see reds) |
| pair A2 | ottr suite + ottr suite | 1096 s / 1093 s | — | 9.69 | 14.38 | 2.10 GiB (2197988 KiB) | — | 0 fail |
| pair A3 | ottr suite + ottr suite | 1181 s / 1188 s | — | 3.21 | 10.46 | 2.09 GiB (2186484 KiB) | — | 0 fail |
| pair B1 | ottr suite + alate chain | 1178 s | 184 s, harness fault | 9.25 | 10.60 | 1.17 GiB (1223448 KiB) | — | 0 fail |
| pair B2 | ottr suite + alate chain | 1354 s | 202 s, harness fault | 4.10 | 16.27 | not captured | — | 1 fail (see reds) |
| pair B3 | ottr suite + alate chain | 1085 s | 634 s, chain exit 0 | 5.78 | 11.25 | 1.09 GiB (1140392 KiB) | — | 0 fail |

The alate chain faults in B1 and B2 were the measurement harness's own: the
copied tree had no `.git`, so alate's `mutation-delta` asserted
`unknown ref HEAD` and the chain died after 3 minutes. B1/B2 therefore
measure a suite with a short early overlap, not a full chain beside it;
round two below supplies three complete chains.

The kernel's cgroup memory counter includes page cache. The cap hits on
record are exact: the baseline and trials 2 and 4 read 12582912 KiB, the
cap itself; trials 1 and 3 peaked below it (10.99 and 11.67 GiB). The
round-one pairs were NOT sampled for the counter (the column exists from
round two on), so no cap claim is made for them. Reclaim absorbed every
peak and no run died of memory. The proc RSS column is a container-wide
sum over all `bun` and `node` processes (the sampler cannot select the
measured runs' process trees), so it also counts this measurement turn's
own runtime and any ambient processes in the same container; it is an
upper bound, not a per-run figure. Its usable signal is comparative:
about 1.1 GiB with one suite running versus up to 2.10 GiB with a pair,
on a quiet board. Suite slowdown versus the 1024 s baseline: +6 % to
+33 % per run, on top of an ambient load of up to 10 (host-wide; other
worker containers' work shows in it).

### Round two (send-back): three complete mixed trials

Suite + alate chain side by side, the chain from a copy with a baseline
`git init` commit, a fresh guard snapshot per trial. A watcher sampled the
chain home's `agent` subtree mtimes every 10 s in trials 2 to 4.

| trial | suite wall | chain wall | load before | peak 1m load | peak proc RSS | cgroup counter peak | chain result |
| --- | --- | --- | --- | --- | --- | --- | --- |
| trial 1 | 979 s, 0 fail | 615 s, exit 1 | 1.30 | 10.05 | 1.10 GiB | 10.99 GiB | home-guard aborted the chain |
| trial 2 | 1041 s, 0 fail | 647 s, exit 0 | 10.29 | 12.53 | 1.13 GiB | 12.00 GiB (the cap) | home-guard ok |
| trial 3 | 1049 s, 0 fail | 668 s, exit 0 | 16.65 | 15.63 | 1.10 GiB | 11.67 GiB | home-guard ok |
| trial 4 | 1046 s, 0 fail | 658 s, exit 0 | 5.85 | 13.12 | 1.08 GiB | 12.00 GiB (the cap) | home-guard ok |

Trial 1's chain died on alate's own home-guard test (`home-guard: mtime
changed: agent`, `agent/codex-client-version.json`), with zero failing
chain tests. The watcher ran in trials 2 to 4 ONLY, so it cannot identify
who wrote the files in trial 1: the writer could have been either process
of that pair or an external one, and it stays unattributed. What the
watcher shows is narrower: in three watched pairs neither the suite nor
the chain wrote the guarded home subtree. Production does NOT rule this
fault out: compose workers share the home volumes, and the turn home is
per project, not per container, so a pairing can hit the same guard trip
in production. The mitigation is the guard's own detection and the retry,
not isolation.

### Parallel-only red tests

1. `OTTR-1379: GET /api/state stays bounded under uptime-grown session data >
   a rebuild after the transcripts grew answers under the 2 s bound` —
   3430.77 ms in pair A1's second suite (bound 2 s), once in five parallel
   suite runs of round one; round two added three green parallel suite runs.
   Cause: UNRESOLVED, and the available numbers do not measure the request.
   Bun's 3430.77 ms is the TEST's wall time (fixture build plus the timed
   request); the 2 s bound applies to the request alone, so no request-level
   overshoot factor is established from it. The controlled experiment
   (2026-12-30) timed filtered TEST walls: three runs alone (10.15-10.34 s)
   and six beside a 20-thread busy loop (10.82-11.50 s, load 13.5-17.5 of
   24 CPUs), a +5 % to +11 % test-wall sensitivity. That is consistent with
   contention sensitivity, but it measures the test, not the request, so it
   neither establishes nor rules out a mechanism. Disposition (user
   decision, 2026-12-30): keep the 2 s bound and ship the slot setting
   with default 1; tracker card OTTR-1690 investigates the mechanism with
   request-level timings. A bound raise happens only through that card,
   with a proven mechanism and the user's approval.
   Resolved (2027-01-01, OTTR-1690), two causes. First, the request also rebuilt
   the 13 projects that earlier tests of the file leave behind: 1,396 ms of
   processor time with them and 582 ms without (load 60), up to 2,327 ms in one
   process with 17 other test files. Second, a busy host stretches the wall clock
   (2,668 ms). So the test measures its own project alone, and, as the user decided
   on that day, in processor time of the thread that runs the app. The bound stays
   at 2 s. The code before the OTTR-1379 fix needs 3,169 to 3,544 ms, so the test
   still finds that fault.
2. `the half-done review checkout (OTTR-1664) > a half-done checkout mixed
   with a real edit still refuses` — pair B2's suite, 655.55 ms. The test
   lives in `src/worktree.test.ts` and is the exact test the open card
   OTTR-1680 names as flaky (`throw ENOENT mid-poll`), so the firing is a
   known-flake firing by test identity; the B2 log captured the failing
   test's name and duration but not its error body, so the body-level match
   to the ENOENT class is NOT proven. Three controlled load runs of the same
   test on 2026-12-30 passed, so it did not reproduce. Not a two-holder
   logic break. Disposition (user decision, 2026-12-30): leave the flake to
   OTTR-1680, which owns the test; OTTR-1680's fix merged to origin/main on
   2026-12-30, so this branch carries it after the rebase.

### Two-container trial (host-run appendix)

The in-container measurement cannot produce the two-container numbers: the
turn's container exposes no docker socket and allows no cgroup delegation.
The operator runs this trial on the host before relying on slots above 1
in production (the setting ships at 1, so nothing depends on it today).
`<worker-service>` is the compose file's worker service name.

    # On the ottr host, from a scratch directory (NEVER the board checkout):
    mkdir -p bench-a bench-b
    # Each container clones its OWN tree from origin into a bind mount, so
    # no command touches the live checkout, and the two containers never
    # share a source tree (send-back 3: the earlier draft ran git and bun
    # install in the shared /workspace/ottr checkout).
    # Start both containers in the background, so the two suites really run
    # side by side:
    docker compose run --rm --name bench-suite-a -v "$PWD/bench-a:/bench" <worker-service> \
      bash -lc 'git clone --depth 1 https://github.com/ottr-ai/ottr /bench/src && cd /bench/src && bun install --frozen-lockfile && mkdir -p /bench/tmp && TMPDIR=/bench/tmp bun test --timeout=20000 > /bench/suite.log 2>&1; tail -8 /bench/suite.log' \
      > bench-a/container.log 2>&1 &
    suite_a=$!
    docker compose run --rm --name bench-suite-b -v "$PWD/bench-b:/bench" <worker-service> \
      bash -lc 'git clone --depth 1 https://github.com/ottr-ai/ottr /bench/src && cd /bench/src && bun install --frozen-lockfile && mkdir -p /bench/tmp && TMPDIR=/bench/tmp bun test --timeout=20000 > /bench/suite.log 2>&1; tail -8 /bench/suite.log' \
      > bench-b/container.log 2>&1 &
    suite_b=$!
    # Sample each container's own memory use while both run; end it with
    # Ctrl-C when both containers have finished:
    watch -n 5 'docker stats --no-stream --format "{{.Name}} {{.MemUsage}} {{.CPUPerc}}" bench-suite-a bench-suite-b'
    wait "$suite_a" "$suite_b"
    # Collect: the bind mounts keep the logs on the host (send-back 3: the
    # earlier draft wrote them inside --rm containers and read them back
    # with docker logs, which never saw them).
    tail -8 bench-a/suite.log; tail -8 bench-b/suite.log
    docker rm -f bench-suite-a bench-suite-b 2>/dev/null
    # Read every red test with its error body from the mounted logs before
    # deleting the scratch directories.

Record here afterwards: both walls, each container's memory use against
its own limit, and each red test with its error body. The
single-container pairs above stay the conservative CPU and load evidence;
the two-container run adds the per-container memory verdict.

### Decision

- The suite capacity is one setting: the global kv key `gate.suiteSlots`,
  an integer 1 to 8, default 1. The value 1 is exactly the pre-1552
  behavior, so every pre-1552 gate-slot test passes unchanged.
- Default 1: the pairs showed two parallel-only red tests and slowdowns up
  to 33 %; the rule for shipping default 2 required no red test and less
  than about 30 %. The operator raises the value through
  `POST /api/gate-slot/settings` when the flaky bounds are fixed.
- Suite holders: at most `suiteSlots` rows of class suite. A mutation run
  still holds the gate alone: a mutation acquire grants only when no holder
  of any class exists, and nothing passes an ungranted mutation row in the
  queue.
- Grant rule (one store transaction, send-back 3 shape): a suite grants
  when no mutation holder exists, suite holders sit below the setting, and
  the requester is the queue head (its own row is the oldest, stale-head
  guard kept). A mutation grants when no holder exists at all and it is the
  queue head. Eligibility reads the RAW holder set: no row is ever filtered
  out for the requester, so a dead predecessor keeps its place until its
  own release or the expiry sweep reaps it, and a queued answer's rank
  counts every holder exactly like the board stamp does. A holder row of
  the same card naming a higher turn (the live replacement) refuses the
  grant and answers queued WITHOUT upserting a row, exactly like the
  stale-head guard refuses a newer queue row. There is NO displacement and
  NO swap-on-acquire: a holder's own re-acquire answers GRANTED with the
  held row untouched (any class — the base contract), with one refusal the
  operator decision adds (OTTR-1699): a turn that holds a suite slot and
  asks for the class mutation is refused — no write, no queue row — and the
  route answers 409 with the text `this turn holds a suite slot: call
  gate_slot release first, then acquire the class mutation`; the tool
  releases and re-acquires to switch classes. One turn never holds two
  classes, a mutation holder's row never downgrades, and no holder ever
  queues behind itself. A replacement queues FIFO like any waiter and can
  never take its predecessor's unit ahead of an older waiter.
- The queue stays one FIFO list ordered by `(requested_at, task_id)`.
  Position numbers count every holder plus the rank.
- The tick's queue pass hands one claimed queue-mode head per call when the
  head's class fits (suite capacity left, or no holder for a mutation head);
  a live poll head grants through its own acquire, as before. The claim is
  a guarded store transaction that re-checks capacity, head identity, the
  row's class, and the stale-turn guard at claim time, so a state change
  between the pass's read and the claim cannot start a card that cannot
  acquire. While a handed head stays claimed, the next hand waits: the
  slot the head is destined for stays idle, and NO promise bounds that
  wait (send-back 3 corrects this paragraph). Claim expiry only clears
  the claim stamp — the row stays the head, so the next pass claims the
  SAME card again; the slot may sit idle across several ticks while a
  claimed head is slow to start. The reap's 10 minute bound is what makes
  the head claimable again after a dead claim; it selects no other card.
- The drain estimate (the tool's early-park number) is one small ordered
  simulation (OTTR-1699 operator decision). The input is the classes of the
  holders and of the queue rows before the waiter, in their order, the unit
  count, and each class's mean. Every unit keeps one end time, all starting
  at 0: a suite takes the unit that is free first and adds the suite mean; a
  mutation starts when all units are free, and all units end together after
  the mutation mean. A waiting suite reads the smallest end time, a waiting
  mutation the largest, so every mix has an estimate, at one unit too. With
  suite mean 13 and mutation mean 60: two units with holders [suite, suite]
  read 13 for a waiting suite; two units with holder [suite] and queue rows
  [mutation, suite] read 86 for a waiting mutation; one unit with holder
  [mutation] reads 60 for a waiting suite.
- Release, settle release, cancel release, sweep, and claim reap stay exact
  per-`(project, task, turn)` deletes: they touch only the caller's holder
  row and never another holder's slot. The settle's reservation check reads
  the full holder list and fails open on a read fault: with several holders,
  falling back to the oldest holder would brand a valid holder's wait
  marker as forged, and accepting is safe because the release frees only
  the exact row.

### Store and migrations

- `gate_slots` now holds one row per holder:
  `PRIMARY KEY (holder_project, holder_task, holder_turn)`. The `id` column
  stays the gate family id (`host`) that the queue rows reference. The
  column set does not change, so the SQLite/PostgreSQL parity test needs no
  update. `GateSlotView` keeps its two fields (`holder` is the oldest
  holder, or null); the full holder list and the setting ride new store
  methods (`gateSlotHolderRows`, `gateSlotSuiteSlots`,
  `gateSlotSetSuiteSlots`, and `gateSlotFullState`, which returns the view,
  the holder rows, and the capacity at one instant — the routes, the stamp
  pass, and the queue advance read it instead of three separate reads, so a
  concurrent grant can never mix states).
- SQLite: fresh databases get the new shape from the global DDL; an existing
  database is detected by its old `id TEXT PRIMARY KEY` shape in
  `sqlite_master` and rebuilt in one transaction (create the new table,
  insert the live holder rows by explicit columns, verify the row count,
  swap).
- PostgreSQL: one numbered step appended to the global migration list
  performs the same rebuild; `applyPostgresMigrations` runs each step
  atomically with its schema-version record.
- The setting lives in the existing global `kv` table. No new table, no new
  column.

### Readers of the holder and queue state (updated in this card)

- `src/globalStore.ts`: view, acquire, release, releaseHolderOfTask, sweep,
  claim head/expire, drop task, holder rows, setting read/write.
- `src/gateSlot.ts`: sweep, queue advance, hold stamp, release duration
  record, the store interface; `liveGateWaitRow` stays queue-only.
- `src/app.ts`: the four run-token routes, the admin GET view, the grant
  record; new admin settings routes (`GET`/`POST /api/gate-slot/settings`).
  The STATUS route and the admin GET add the holder list and the capacity
  to their payloads (both from `gateSlotFullState`); the acquire, queue,
  and release answers keep their exact shapes. The acquire answer's drain
  estimate runs on the same full-state read: the ordered classes of the
  holders and of the queue rows before the waiter feed the simulation. A
  failed estimate read answers the stored queued place without the
  estimate, never a 500, and a suite holder's mutation request answers 409
  with the refusal text (OTTR-1699 operator decision).
- `src/turn.ts`: settle release and cancel drop hooks, the tick pass,
  `gateSlotHoldsReservation`, the loop-bound park reason.
- `extension/tracker.ts`: the `gate_slot` tool's status text (one line per
  holder, plus the capacity when the payload carries it).
- `.agents/skills/check-ottr-board/scripts/board-report.ts`: the
  running-verdict gate excusal (the holders list).
- `src/server.ts`: the stale-pass view passthrough (shape only).
- `src/ui`: no direct gate-slot reader; the drawer renders the hold reason
  text only. The task text names `scripts/board-report.ts`; that path does
  not exist — the board report lives at the skill path above.

### OTTR-1456 compatibility

The queue pass still claims only the live unclaimed head and stops there; a
later "skip a head that cannot start" change inserts at that same single
point.

### Risks

- Lowering the setting below the active holder count does not evict
  anybody; new grants wait until the count drops under the setting.
- A queued card whose head class does not fit waits one extra tick per free
  unit. A claim can be repeated, so the delay is not always one tick.

## The merge head check in the acquire route (OTTR-1671, rework 2027-01-01,
check-first)

One rule: a merge turn does not get the slot for an outdated head. Source:
operator supervision 2026-12-24 to 2026-12-27 (OTTR-1540 lost runs to heads
that went stale in the queue, then rebased and queued again behind main).
Order: check first, grant after it — nothing needs an undo.

- Where: the acquire route (src/app.ts), before `acquireGateSlot`, only for
  a merge turn. The route reads the gate's full state once, then checks the
  head only when the look ahead says the grant would happen now: this turn
  is no holder, the class fits the capacity, and the queue is empty or this
  card is its first row. Otherwise the route goes on to `acquireGateSlot`
  unchanged — a holding turn is granted untested (the exact-holder grant
  stands), a queued answer never fetches.
- The stale answer writes nothing: the route answers
  `{ status: "stale", target }` at once, and a queue row, if there is one,
  stays exactly as it is — field for field, place and timestamps included.
- The look ahead can be wrong in a race. Then the turn gets the slot
  without a check, or one fetch was for nothing. Both are accepted.
- The check: `resolveTarget` picks the target (the `targetBranch` setting,
  else the captured origin default, else the old chain); a local-only target
  grants. `fetchOriginBranch` fetches the pinned origin, its pointer guard
  included. The head is the card worktree's HEAD through
  `sealedGit(["rev-parse", "--verify", "HEAD^{commit}"], worktree,
  gitAnchor(mainPath, worktree))`, like the other turn-side readers. The
  comparison is `git merge-base --is-ancestor
  refs/remotes/origin/<target> <head>` with the board's own git: exit 0 is
  fresh, exit 1 is stale. PR mode runs the same check. A turn that fakes
  its tracking ref gets the slot as today and only wastes its own run —
  accepted.
- LFS: on stale, the route loads the fetched tip's missing LFS objects with
  the merge start's load (`loadMergeLfs`, OTTR-1684), because the turn
  rebases next. A failure logs one line and the answer stays stale.
- The tool: on status "stale" it returns "origin/<target> has moved. Rebase
  your branch now, then call gate_slot acquire again. Your place in the
  queue is kept." The running turn rebases at once and calls acquire again.
  No park, no second turn, no budget, no board-queue stamp.
- Failure is fail-open: a failed state read or a failed git step (fetch,
  comparison, head read) logs one line and the route goes on as today. A
  merge gate never stops for a network fault.
- Dropped on purpose from the first design
  (/data/ottr/handoffs/OTTR-1671-first-design.patch): holder time limits,
  idle release, heartbeats, settings, a verdict cache, and a work-card
  mutation rule (architecture work may run mutation gates; OTTR-1709 moves
  suites off the slot). The grant-then-undo order of the first rework is
  gone with this section: no store write, no undo. No schema change, no
  setting, no notice, and no change of src/prompts.ts.

Acceptance (sequence tests, real store, real git): an empty gate and an
empty queue with a stale head answers "stale" with no holder and no row; a
first queue row with a stale head answers "stale" and the row stays the
same field by field; a holder that asks again is granted without a fetch; a
turn that is not first in the queue does not fetch; after the rebase the
same turn answers "granted"; a failed fetch grants and logs; the tool
prints the stale text and stamps no board-queue hold.
## State frame view (OTTR-1670)

Every `/api/state` frame carries an optional `gateSlots` view. Older servers
omit the field, and the UI then renders no indicator. The view holds the
suite-slot capacity (`slots`) and one row per holder and waiter, holders
first. Each row names `kind` (`"holder"` or `"queued"`), `project`, `task`,
`class`, its time in `at`, the queue claim stamp in `claimedAt` (holder rows
ship `null`), and `title`. The title resolves from the frame's own card
index, so a project the board no longer serves ships `title: null`, and the
UI shows the id alone. The UI renders a list of slots (never one fixed
slot), reads no new route, and updates through the existing state stream.

The view rides the board's write tick, not a publish per slot write: no
hook sits in the slot helpers. The tick compares the write mark of every
project store and of the global store, which holds the slot tables, and
publishes when one moved (docs/specs/postgres-backend.md "Store write
mark"). One limit follows: the view is at most one tick (5 s) behind a
slot write.

## Stale queue-head hand to the first poll waiter (OTTR-1456, 2027-01-01)

An idle gate can sit behind a queue-mode head whose claim went stale: the
tick claimed the head, the scheduler could not start the card, and the row
kept the claim. The operator rule for the store grant adds one case to
`GlobalStore.gateSlotAcquire`: when the gate is free for the requester's
class, the head row has mode `queue`, its `claimed_at` is more than 60
seconds old (`GATE_STALE_CLAIM_MS`), and the requester is the first poll
waiter in queue order (`requested_at, task_id`), the gate grants to the
requester. A mutation in the queue before that waiter ends the rule, also as the
head itself, because a mutation needs the whole gate. The waiter's row must name the
turn that asks, so a late request of an ended turn takes nothing. The head row keeps its `requested_at`, its claim and its place;
its own acquire still grants through the head rule, so the blocked card
returns to normal order the moment its card can start.

The rule reads only columns that exist. It stores no refusal, asks no
scheduler, and adds no table, column, or mark; the acquire retry loop
already re-runs every 500 ms, so the rule needs no extra signal. Identity
stays project-qualified end to end: a card with the same id in another
project never matches the head row or the first-poll row.

Operator fallback used for the queue-mode extension: the 2027-01-01 night
case (a head at its project's parallel limit, below-limit queue waiters
behind it, no poll waiter) needs each waiter project's running-turn count
and `maxParallel`. Both live in the per-project stores; the global store
holds only holders and waiters, so the extension needs cross-store
plumbing in the grant path — more than a few lines. That extension ships
separately; this change grants poll waiters only.

Acceptance: the five operator tests in `src/gateSlot.test.ts` (61 s grant
with the head row unchanged, 59 s stays queued, two simultaneous waiters
grant exactly one, head-first again after the bypass holder releases,
same-id card in another project never matches) and the same sequence
mirrored in `src/postgresStore.test.ts`. The 61 s test and the
head-first-again test fail without the new grant case.

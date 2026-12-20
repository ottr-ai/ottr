# The gate-slot restart bound counts only restarts whose run never got the slot

OTTR-1492, P3. Extends the OTTR-1387 loop bound documented in
docs/specs/full-suite-slot.md ("Death, end, restart", "Loop bound").

## Why

CLIP-237 (2026-12-20): a release delta round ended three turns on the
`GATE_SLOT_WAIT` marker. The third run had taken the suite slot, run its gate,
and queued for the mutation slot. The bound still parked the card with
"The host gate slot stayed busy across 3 restarts" — a park that names a jam
that did not happen: the slot freed for that card's run. The bound's count
(`holdAttempts` under `hold_kind='gate-slot'`) counts consecutive marker ends
and never learns that a run held a grant.

## Behavior

The bound (`GATE_SLOT_MAX_RESTARTS = 3` in src/turn.ts, `planGateSlotBound`
and `stampGateSlotHold`) keeps its park for a slot that never frees. One new
fact resets the count: when the settling turn's own run was granted the gate
slot during the run, the settle counts from 1 instead of growing the count.

The grant fact is a recorded state, never parsed from run text:

- New nullable column `tasks.gate_slot_grant_turn` (INTEGER in SQLite,
  bigint in PostgreSQL): the turn row id whose run recorded a grant; null =
  no grant recorded.
- The acquire route (`handlePOSTGateSlotAcquire` in src/app.ts) writes
  `{ gateSlotGrantTurn: grant.turn }` to the card's row when `acquireGateSlot`
  answers `{ status: "granted" }`, after the grant, before the response. The
  value names the caller's bound turn (the grant the routes already resolve).
- The settle reads the column fresh (`st.task` is the claim-time row; the
  acquire lands mid-run, after the claim): `gateSlotGrantThisRun(st)` returns
  true only when the column equals `st.mx.turn.id`, the settling turn's own
  row id. One helper serves both counters (`planGateSlotBound`'s park
  decision and `stampGateSlotHold`'s stamped count), so the two expressions
  stay in lockstep by construction.
- Count rule in both places: granted this turn → 1; else the existing rule
  (`isGateSlotWaitReason(st.task.needsReason)` → `holdAttempts + 1`, else 1).

A granted run that then queues for the next class (the CLIP-237 shape) ends
with count 1. Three consecutive granted marker ends keep the card queued.
Three consecutive ungranted marker ends park with the jam reason as today.

## The grant record's lifecycle census

Every cell of the new acquired-then-released state, with its behavior:

| # | Cell | Behavior |
| --- | --- | --- |
| 1 | First acquire on a free slot | Granted; record written for the bound turn. |
| 2 | Acquire granted after polling (slot frees mid-wait; own row is head, no holder) | Granted answer; record written. |
| 3 | Re-acquire while already holder (same identity answers granted) | Record re-written, same turn id; idempotent. |
| 4 | Grant through the head rule (free slot, own queue row, no holder; claim expired or not) | Granted answer; record written. |
| 5 | VM-token acquire (first use binds the card's open turn) | Same route tail; record written for that turn. |
| 6 | Acquire answered queued (budget spent; the queue stamp and marker follow) | No record write; column unchanged; the count grows as today. |
| 7 | Stale caller (turn ended mid-wait; `acquireGateSlot` returns without acquiring) | No record write. |
| 8 | Route refuses before the store call (no credential, no bound turn, not the live turn, unknown project or task, bad class or waitMs) | No record write. |
| 9 | Tool release between gates (suite released, mutation queued) | Record kept. This is the shape the reset exists for. |
| 10 | Settle release paths (ordinary end, killed-run settle, tracker-error settle, detached-run stop, lost-run sweep settle, boot recovery, `releaseRunClaim` belt) | Record kept. The turn-id match makes a past grant inert for any later turn. |
| 11 | Release error exits | Record kept; the release's own failure handling is unchanged. |
| 12 | Dead-holder sweep and queue-row sweep (`sweepGateSlot`) | The record is card state, not slot state; untouched. A swept dead holder's turn settles through cell 10. |
| 13 | Claim reap (`reapGateSlotClaims`) | Record untouched. |
| 14 | Predecessor grant attempt (a superseded run's token) | Refused before the store call (the routes' live-turn edge); it cannot record. The VM bind path binds only the card's open turn. |
| 15 | Grant recorded for turn N read during turn N+1's settle | Inert: the settle matches the column against its own turn id only; turn ids are per-task autoincrements. |
| 16 | Cancel (`dropGateSlotForTask`) | Record untouched; the cancellation latch blocks a replacement turn, so the value can never match again. |
| 17 | Read/write transition inside the settle | The settle reads the column fresh twice (park decision, stamped count) with no interleaving writer: the card is running, so the tick's stamp pass skips it, and the record's only writer (this card's live turn) cannot run mid-settle. `writeSettledCard` zeroes `holdAttempts` between the reads; the stamp's write is the final authority. |
| 18 | Record-write failure after a granted acquire | The route logs through the gate-slot log seam and still returns the grant: the caller holds the slot, and a 500 would make the agent skip or mishandle its gate. Degraded, fail-safe: the count does not reset, so the bound may park after three granted rounds. It never stalls the slot. |

## Store

- SQLite: `gate_slot_grant_turn INTEGER` joins `TASKS_DDL` (fresh databases)
  and the ordered convergence in `ProjectStore.open`
  (`ALTER TABLE tasks ADD COLUMN gate_slot_grant_turn INTEGER`), the
  `hold_kind` pattern.
- PostgreSQL: one new numbered step in `projectMigrations`
  (`ALTER TABLE tasks ADD COLUMN gate_slot_grant_turn bigint`), committed
  with its schema-version record. Fresh databases run every step.
- The shared fresh-SQLite-versus-PostgreSQL parity test covers the column on
  both sides with no exclusion changes.

## Acceptance checks

- Sequence test with the real store (src/turn.test.ts): three consecutive
  marker ends whose runs were each granted the slot before they queued again
  keep the card queued with `holdAttempts` 1; three ungranted marker ends
  still park with `The host gate slot stayed busy across 3 restarts`. A
  granted round followed by two ungranted rounds parks on the third — the
  grant of an earlier turn does not leak into later turns.
- Route test (src/app.test.ts): a granted acquire records
  `gateSlotGrantTurn` for the caller's bound turn; a queued acquire leaves
  the column unchanged.
- `bun run check` and `bun test --timeout=20000` exit 0.

## Non-goals

- No change to the queue route, the `gate_slot` extension tool, the marker
  texts, `GATE_SLOT_MAX_RESTARTS`, the park reason, or the position text.
- No grant record for a queue stamp (`/api/gate-slot/queue` never grants).
- No UI, prompt, or README change: the bound is server-internal behavior.

## Alternatives considered

- Grant history table in the global store: rejected — the settle reads the
  card's own row already, and a second dual-migration surface (SQLite global
  DDL plus PostgreSQL global step) buys nothing the task row carries.
- Deriving "was granted" from the slot view at settle time: rejected — a
  released grant leaves no trace in the view, and CLIP-237's runs released
  before they queued.
- Clearing the record on release: rejected — the settle must read it after
  the run released and re-queued; the turn-id match already keeps stale
  values inert.

## Risks

- A failed record write degrades to today's behavior (early park); the route
  still answers the grant, so the slot never stalls (census cell 18).
- The fresh `getTask` per marker end adds one read per marker settle; marker
  ends are rare (bounded by the restart bound itself).

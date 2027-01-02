# Release-first order of work (OTTR-1677, operator design 2027-01-01, rule cut)

## Why

On 2026-12-24 the last review round of Clipshelf v0.14.0 waited over an hour, while
worker-a held 17 turns and 11 of 12 GB memory and worker-b sat idle with 1 turn.
The dispatcher also had no reason to prefer release work over older ordinary
cards of the same project. The operator cut the design to two rules.

## Rule A — the worker choice balances turns

`chooseWorkerUrl` (src/workers.ts) picks the classic worker dispatch url:

1. The worker with the fewest running turns wins. The turn loop buckets its live
   runs by `new URL(url).origin`, and the choice reads them through a Map.
2. Equal counts go round-robin: the caller advances a seed per dispatch, and the
   tied urls rotate by it. URLs compare by `new URL(url).origin` on both sides —
   the chooser's compare and the turn loop's run bucket — so a configured url
   that spells the default port counts as the same worker as its short form.
3. A worker whose last start failed (WorkerConnectError, recorded by the
   runner's settle, keyed by url origin) comes last for five minutes
   (WORKER_RUN_FAIL_MS). A start the worker accepted clears the origin's record
   again, so a worker that answers ranks by its turns (send-back 3).
4. With one worker nothing changes. Without a choice (probe, VM paths) the
   round-robin rules, as before.

There is no second try on another worker inside one dispatch: a failed start
settles as a lost worker, and classify requeues or parks the card as on
origin/main (operator decision 2027-01-01).

## Rule B — release first, inside one project only

`pickRunnable` (src/scheduler.ts) reorders the queue list once, where it is
built: a live release's card and its open findings (`releaseHeldIds`) go to the
front, in queueOrder; the rest follows, also in queueOrder. The pickers
(`mergeSlot`, `grillSlot`, `pickWorkSlots`) are origin/main's and walk that one
list. There is no release-readiness flag and no per-project turn count.

## Rule C — finish before you start (operator, 2027-01-02)

1. A started card beats a new one. `startOrder` puts the `todo` cards behind the
   others. Rule B still comes first and keeps its own order. On 2027-01-01 three cards of one project
   waited over three hours for their last short turn, behind ten new long ones. On
   2027-01-02 a crash cut 16 turns, and five new cards took the slots of cut ones.
2. The same order holds over all projects. With a total limit, the loop over the
   projects runs three times: first only the merges, then only the started cards, then
   all cards. The projects keep their fixed order, so before, the merges and the
   started cards of a later project got no slot while an earlier project had new work.

"#2 in queue" on a card counts in `startOrder`.

## Tests

- The chooser: fewest turns wins; equal counts rotate by the seed; a worker
  whose last start failed comes last within the window and ranks normally after
  it; an accepted start clears the record (send-back 3); URLs compare by origin
  — the configured `http://worker-a:80/` and the loop's short `http://worker-a`
  read as the same worker; one worker changes nothing.
- The real runner: a closed port's failed start sends the later dispatches to
  the live worker, recorded by the runner's settle, not by a hand-set time.
- The queue: a live release's finding starts before an older ordinary card; a
  queued release merge beats an older qualified plain merge; without an open
  release the order is queueOrder as today.

## Accepted limits (operator decisions 2027-01-01; decisions, no findings)

- Findings 14, 15: two projects with a release at the same time keep the
  registry order between themselves; the open child of a cancelled finding can
  wait one turn behind older ordinary work.
- Findings 25, 26: the merge slot and a queued grill card keep their own places
  before the release cards.
- Findings 27, 34, 35: while the microVM pool is full, or while every worker is
  on hold, a waiting release card keeps its project's free place. An older sweep
  or board check of that project waits until then.
- Findings 28, 29: when the dependency read of a release card throws, the pass
  of this project ends there and runs again with the next tick; an older ready
  card of the same project can wait one turn.

Findings 16 and 17 (the false-release-readiness shapes) disappear with the
removed order pass.

## Non-goals

- Scouts keep the lowest priority and the registry order in `pickScout`.
- No change to merge holds, review holds, or OTTR-1250's merge/PR ordering
  questions.
- No gate-slot changes: OTTR-1456 owns the gate queue's unusable head, and the
  board's own runs' visibility is its own card.
- No new worker settings; no new state. The chooser is pure.

## Risks

- The choice reads the loop's in-memory turn counts, which lag a worker takeover
  by one tick.
- The five-minute failure memory sits in the server process: a restart forgets
  it, and the next dispatch may pick the failed worker again once.

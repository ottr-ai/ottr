# Release-first order of work (OTTR-1677, operator design 2027-01-01, rule cut)

## Why

On 2026-12-24 the last review round of Clipshelf v0.14.0 waited over an hour, while
worker-a held 17 turns and 11 of 12 GB memory and worker-b sat idle with 1 turn.
The dispatcher also had no reason to prefer release work over older ordinary
cards of the same project. The operator cut the design to two rules.

## Rule A — the worker choice balances turns

`chooseWorkerUrl` (src/workers.ts) picks the classic worker dispatch url:

1. The url with the fewest running turns wins. Counts key by the full url, in a
   Map, so two endpoints of one host count separately.
2. Equal counts go round-robin: the caller advances a seed per dispatch, and the
   tied urls rotate by it.
3. A retry after a failed /run (WorkerConnectError) takes the other url:
   `runWorker` hands the failed url to the next choice, which leaves it out while
   another url exists. One retry; a busy answer and a pinned url settle as
   before.
4. With one worker nothing changes. Without a choice (probe, VM paths) the
   round-robin rules, as before.

No failure records, no recency window, no memory readings.

## Rule B — release first, inside one project only

`pickRunnable` (src/scheduler.ts) reorders the queue list once, where it is
built: a live release's card and its open findings (`releaseHeldIds`) go to the
front, in queueOrder; the rest follows, also in queueOrder. The pickers
(`mergeSlot`, `grillSlot`, `pickWorkSlots`) are origin/main's and walk that one
list lazily, so a dependency read that throws for a later card blocks nobody.
The order of the projects stays as on origin/main: no order pass, no
release-readiness flag, no per-project turn count.

## Tests

- The chooser: fewest turns wins; equal counts rotate by the seed; the failed
  url sits out; one worker changes nothing. A real failed /run on the first
  worker retries on the second (a live Bun server pair).
- The queue: a live release's finding starts before an older ordinary card; a
  queued release merge beats an older qualified plain merge; without an open
  release the order is queueOrder as today; a dependency read that throws for a
  later card blocks nobody.

## Accepted limits (operator decision 2027-01-01)

- Finding 14: two projects with a release at the same time — the release-first
  rule lives inside one project, so the projects keep the registry order
  between themselves.
- Finding 15: the open child of a cancelled finding — the closure follows links
  over the queued cards, and a cancelled finding reads as done, so such a child
  can wait one turn behind older ordinary work.

Findings 16 and 17 (the false-release-readiness shapes) disappear with the
removed order pass.

## Non-goals

- No order between two cards of one release, and a kicked grill card still
  starts before release work: accepted (a user waits for the grill's answers).
- Scouts keep the lowest priority and the registry order in `pickScout`.
- No change to merge holds, review holds, or OTTR-1250's merge/PR ordering
  questions.
- No gate-slot changes: OTTR-1456 owns the gate queue's unusable head, and the
  board's own runs' visibility is its own card.
- No new worker settings; no new state. The chooser is pure.

## Risks

- The retry's skip covers one hop: if the second url fails too, the run settles
  as a lost worker and classify requeues it once, as before.
- The choice reads the loop's in-memory turn counts, which lag a worker takeover
  by one tick.

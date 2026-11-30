# The board server's main thread jams after hours of uptime

OTTR-1379, scope narrowed by the operator (send-back 3): this card keeps the CPU
profile of the main thread before and after, and the fix of the one cause the
before profile measured — the per-card sessions-dir listing in the board state
build — with its regression tests. Every other part moved to the follow-up card
OTTR-1393 (see "Moved to OTTR-1393" below); that card holds the blocker texts.

## Symptoms (live board, 2026-11-29)

- Server container started 16:14 UTC. "api slow" log lines per hour: 8, 11, 29, 39, 47 —
  the rate grows with uptime.
- At 20:55 UTC: GET /api/state took 85.6 s, 90.9 s and 169.6 s; the task drawer route took
  9-25 s; POST /api/projects/:project/sync-gate averaged 210 s. No operator batch ran, so
  the OTTR-1354 cause is excluded. The growth axis is uptime itself.
- Earlier evidence (2026-11-28): the main JS thread pinned one full core. A restart cleared
  the jam both days.

## Cause (measured, not guessed)

The `/api/state` build (`stateBuild` → `boardCards` → `taskCardOf`, src/app.ts) resolves a
title for every card of every project on every rebuild. `ProjectStore.resolveTitle`
(src/store.ts) reads the file system per card: `sessionFile` (src/session.ts) ran
`readdirSync` over the project's sessions dir and a linear `find` on every call. The dir
holds one file per session ever run; it grows with every finished turn, and the board
build calls it for every card whose stored title is still unresolved or a draft —
hundreds of full listings per rebuild, each allocating the whole dir.

A rebuild runs on every store write and every TTL-expired GET, so this per-rebuild cost
becomes steady main-thread load that grows with uptime: the sessions dir file count, and
the transcripts of live turns that the same scans re-read.

### Before profile (fixture: 100 open + 2300 done cards, ~7.5k session files, 30 transcripts growing 64 KiB/1.5 s, supervisor and watchers on, 90 s CPU sample of the server's main thread at ~7 min simulated uptime)

| share | frame | what it is |
|---|---|---|
| 77.8% | `readdirSync` | `sessionFile`'s full sessions-dir listing, per card per rebuild |
| 5.9% | `toString` | transcript bytes decoded to string in the title scans |
| 4.5% | `session.ts:33` closure | `names.find()` over ~7.5k entries in `sessionFile` |
| 3.1% | `all` (sqlite) | query row materialization (`boardTurnFacts`, `turnDurations`, `listTasks`) |
| 1.7% | `topTitleChanges` | line split + needle scan of the whole transcript |
| 0.6% | `readSync` | the transcript reads themselves |

Measured wall on the same fixture: GET /api/state avg 1.8 s → 2.3 s across 4 minutes of
growth, max 4.9 s; the board goal bound is 2 s. Extrapolated to the live board's hours of
growth and its constant write-driven rebuilds, this is the 169 s jam.

Full capture: `docs/specs/profiles/before.cpuprofile`.

### After profile (same fixture, same growth, this tree, same 90 s window at ~7 min simulated uptime)

| share | frame | what it is |
|---|---|---|
| 37.8% | `toString` | changed transcripts' bytes decoded for their full rescan |
| 17.8% | `all` (sqlite) | query row materialization |
| 10.0% | `topTitleChanges` | the rescan's line split + needle scan |
| 5.0% | `exactInteger` | sqlite value conversion |
| 3.8% | `readSync` | the transcript reads themselves |
| 0.8% | `readdirSync` | the one listing per project per build |

`readdirSync` fell from 77.8% to 0.8% and the per-card name scans are gone: the
board build lists each sessions dir once per build and resolves cards against a
suffix Map. What remains is the base full rescan of changed transcripts (unchanged
files are cache hits), bounded by the 64 MiB cap. The window captured 8 759
samples against the before run's 59 233 — about 6.8× less main-thread work over
the same window. Measured wall on the same fixture and growth: GET /api/state avg
57–156 ms across the run (max 940 ms; the cold first rebuild alone hit 2.9 s
once), against the before run's 1.8–2.3 s average climbing to a 4.9 s max.

Full capture: `docs/specs/profiles/after.cpuprofile`.

## Change (this card's scope)

`sessionFile` resolves against a per-build snapshot when the caller carries one
(src/session.ts): `SessionDirCache` holds the dir's names and a suffix Map of them
(the first name per suffix wins, like the uncached `find`); the first lookup lists the
dir once, the rest of the build resolves against that snapshot (O(1) per card; an id
holding an underscore scans the snapshot's names with the uncached rule, because the
map keys on the text after a name's last underscore), and files created mid-build
appear on the next build. The snapshot never changes which file is picked. The cache
is a parameter, not module state:

- The board build creates one snapshot per project per build (`projectCardCtx` in
  src/app.ts) and threads it through `taskCardOf` → `frozenTitleFrom` →
  `resolveTitle` → `firstSessionTitle`/`firstWorkTitle`. One rebuild costs one
  `readdirSync` per project instead of one per card.
- Every other caller — the store's title persistence (`resolveTitle` with no cache),
  the drawer, the resume guard, the model lend, the transcript capture — keeps the
  base per-call listing, so no decision or capture reads a stale snapshot. The
  send-back probes showed why the separation must be structural: the title scanners
  are shared by store persistence (`resolveTitle`'s `writeWorkTitle`) and by the
  title-generation decision (src/turn.ts:5639), so caching inside them breaks
  non-board consumers.

Non-goals: no rewrite in another language; no second server process; no new npm
dependency; no schema change.

## Moved to OTTR-1393 (not on this card)

- The Done window cut before the card build (`boardCards` restructure,
  `settledRowUnread`/`settledRowCardRef`) — the "incomplete-acceptance" blocker.
- The event-loop self-measure (src/eventLoop.ts, the per-minute delay log, the
  five-minute board advisory, server wiring) — the "window-accounting" blocker.
- Decision-path freshness defaults (model lending, the resume resend guard, the
  check-turn capture) and the removal of the test-only cache resets in
  src/store.test.ts and src/turn.test.ts — the "stale-session-cache" and
  "test-tampering"/"weak-regression-test" blockers.

## Acceptance

- The jam test (src/app.test.ts, "a rebuild after the transcripts grew answers under
  the 2 s bound") fails before the change (2524 ms measured against the bound) and
  passes after: the fixture is the jam shape (100 open + 2300 done cards, ~7.5k
  session files, 20 transcripts growing 16 MiB), a rebuild runs after the transcripts
  grew, and GET /api/state must answer under 2000 ms.
- A snapshot test (src/session.test.ts, "a board build's snapshot does not see files
  created mid-build") fails before the change: against the base, a mid-build
  transcript resolves immediately; with the snapshot it stays invisible until the
  next build.
- Three equivalence tests (src/session.test.ts, "OTTR-1379 board-build dir snapshot")
  fail against the first snapshot commit (d9a9d6c4) and pass at the head: an id
  holding an underscore resolves through the snapshot, two files sharing an id pick
  the same file as the uncached lookup, and a seeded property over worker-writable
  file names checks that the snapshot lookup always equals the uncached lookup.
- The ready report holds both profiles.
- Production check: after deploy, no `api slow: GET /api/state` line above 5000 ms in
  48 hours (tracked with the follow-up card's deploy).

## Measuring (regenerate the profiles)

Harness (throwaway, outside the repo): `$HOME/.tmp-ottr-1379/harness` — fixture.ts
seeds a project store (2390 cards, ~7.5k session files, 30 growing transcripts/logs)
through ProjectStore; prof-server.ts boots the real src/server.ts against it with
`node:inspector` Profiler around the main thread; grow.ts appends to the transcripts
like live turns; driver.ts polls GET /api/state and logs per-call ms.

## Risks

- The snapshot is per build: a transcript created while a build runs resolves on the
  next build (a card title may lag one rebuild). Pinned by the snapshot test.
- The snapshot memoizes a missing dir per build: a project dir created mid-build is
  found on the next build.

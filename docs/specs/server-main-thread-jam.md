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

## Carried by OTTR-1393 (this branch lands them)

The operator's send-back 3 split moved four parts here. This branch carries
them; the sections above stay this card's (OTTR-1379's) record.

1. The Done window cuts before the card build (src/app.ts boardCards): the rows
   partition into open and settled first, settled rows sort by `newestLanded`,
   and only the visible rows (newest DONE_PAGE, unread answers via
   `settledRowUnread`, starred) reach `taskCardOf`, so one rebuild's per-card
   work stops growing with the done history. The row-form unread rule reads row
   and batched-facts fields; only a legacy research row whose steps harvested
   `unknown` takes the wide read (viewSteps resolves it against the stored
   report). Hidden settled rows ship an index ref (`settledRowCardRef`: row
   fields, the stored session title, the PR occurrence stamp the bell reads)
   with no file-system work and no per-row store queries. OTTR-965's window
   rule and OTTR-1255's full index stay. The release-hold derivation
   (`stampReleaseHolds`) reads every row, because a finding chain can run
   through a hidden settled ancestor.
2. The event-loop self-measure (new src/eventLoop.ts, started by src/server.ts,
   read by the state build): a 250 ms ticker records loop drift; each minute
   the server logs `event loop delay: <max>ms`; five consecutive minutes above
   1 s ship one board warning naming the slowest api route of the trailing five
   minutes (a ring pruned with the window); the server republishes the state
   once on a notice change. Window accounting: `worst` clears only when a
   window closes, a stall inside an open minute survives to its window's log,
   and a stall outlasting several windows closes them one by one and credits
   each with its exact share of the stall interval.
3. Decision-path freshness regressions: every session-transcript lookup that
   feeds a decision or a persistence write reads the directory names fresh.
   The snapshot design above already makes this structural (the cache is a
   parameter; only the board build passes one); this branch pins the
   separation with the send-back probes as tests: the resume resend guard
   (`sessionHoldsPrompt`), the model lend (`sessionModel`), the title-generation
   decision (`firstSessionTitle` uncached), the draft-rename persistence
   (`firstWorkTitle` uncached), and the transcript capture (`readTranscript`)
   each resolve a transcript created after a primed snapshot, plus the carried
   title-scan regressions from send-back 1 (full rescan on any size or mtime
   change).
4. No test-only cache resets: the frozenTitle, resume, and lending tests in
   src/store.test.ts and src/turn.test.ts keep the primed snapshot in place and
   prove the fresh path resolves it.

## Acceptance (OTTR-1393's parts)

- Each carried part has at least one test that fails before that part lands
  and passes after; the ready report records the command and its output for
  each.
- The state-cache design (stateEntry's TTL frame, OTTR-866/OTTR-884) is a
  non-goal: a quiet board's rebuild cadence is unchanged.
- No new npm dependency; no schema change.

## Acceptance
## Acceptance

- The jam test (src/app.test.ts, "a rebuild after the transcripts grew answers under
  the 2 s bound") fails before the change (2524 ms measured against the bound) and
  passes after: the fixture is the jam shape (100 open + 2300 done cards, ~7.5k
  session files, 20 transcripts growing 16 MiB), a rebuild runs after the transcripts
  grew, and GET /api/state must answer with less than 2000 ms of processor time
  (wall clock until 2027-01-01, docs/specs/full-suite-slot.md "Parallel-only red tests").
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


## Risks (OTTR-1393's parts)

- The board warning is advisory: the board never restarts on it, and the
  monitor's timer is unref'd, so a stopped server exits cleanly.
- Only the board build passes a snapshot, so a session-file create, rename or
  delete is visible to every decision and capture caller at once; the carried
  tests pin the resume guard, the model lend, the resend path, and the title
  persistence against a primed snapshot.
- The snapshot is per build: a transcript created while a build runs resolves on the
  next build (a card title may lag one rebuild). Pinned by the snapshot test.
- The snapshot memoizes a missing dir per build: a project dir created mid-build is
  found on the next build.

## OTTR-1701: one state message reads no store per card or alert

Facts (measured 2026-12-31 at commit 0528d8c82; a copy of the live stores with
11 projects and 6,398 cards, no agents, 50 small writes, 61 s, 13 state
messages):

| calls | store method | caller |
|---|---|---|
| 10,530 | getTask | completionSource (src/app.ts), through includeCompletionSources |
| 10,543 | listTurns | completionSource |
| 8,177 | lastSettledTurn | latestTurnError, one read per visible card |
| 5,746 | titleState | resolveTitle, one read per visible card with a stored title |
| 1,729 | getTask | settledRowUnread, legacy research rows |
| 11,658 | getTask | retroFacts (src/supervisor.ts), for each retro card's details |

The global key `notify_live_alerts` held 1,070 alerts of class "complete". Each
alert whose card sits outside the Done window made every later message read the
full card row and all turn rows. A second run (22 messages in 63 s) made 89,284
queries and spent 28.8 s of main-thread time. On the live board the main thread
stops 1 to 2 s in most minutes, and stops up to 28 s after a restart (the
"event loop delay" line in the server log).

Rule (this card): one state build reads the store once per project. It never
reads once per card or once per alert.

- The state build reads the rows of `listTasks` and the batched facts of
  `boardCardFacts` once per project. `includeCompletionSources` resolves its
  candidates against those rows and facts (`completionInputOf`). The digest
  path keeps the per-card reads of `completionSource`.
- The turns scan also carries the settled-turn facts and the durations. The
  alert diff error rule and the medians read nothing extra.
- `title_source` travels in the batched title facts. A stored title needs no
  per-card read. Only a draft title still takes the rename scan.
- `settledRowUnread` reads the reports of the legacy research rows with one
  query per project (`researchReports`).
- `retroFacts` reads the retro cards' details with one query (`retroDetails`).

Non-goals: no new cache, no new trigger, no schema change, no new dependency,
no change to the rule when an alert appears or goes away, no wording change in
src/prompts.ts.

## 2027-01-02: one small change costs 0.6 s, not 1.4 s

Facts: a copy of the live stores (11 projects, 6,785 cards, 7,524 turns in the largest
project), no agents, one card changed every 2.6 s, a CPU profile of the main thread.

| For each change | Before | After |
|---|---|---|
| CPU time of the main thread | 1,382 to 1,607 ms | 599 ms |
| Time until the page gets the frame (median) | 943 to 1,070 ms | 328 ms |
| SQLite | 839 ms, 1,718 calls | 72 ms, 799 calls |
| Git processes | 107 | 14 |
| Size of one frame | 4.07 MB | 3.60 MB |

Rules:

- The two reads that cover all turns (the facts of the board, the open pids) use an
  index of their own. Without it, SQLite reads past the prompts and reports of each row.
- `keyLimitedCards` lists each store once. It read one parent card at a time.
- One frame lists each store once. The count of done cards, the scan for left-over
  processes and the state of the trending scan use the rows that the frame has read.
- `uncommittedFiles` and `syncGateLog` stay out of the frame (`docs/specs/slim-state.md`).
- The flags of a project (`refreshProjectFlags`) are read again at most once in 4 s, and
  only when a git file of the main checkout or the store moved (`gitStamp`, `flagsFresh`).
  Without a move, they are read once per minute.

Limits:

- An edited file in a main checkout shows on the page after at most one minute. Git writes
  no file of its own for an edit.
- A target branch with a slash in its name moves a folder that `gitStamp` does not read.
  Then the next write of the store or the minute limit finds the new commit.
- A git command that failed runs again at the next refresh, so after at most one minute.

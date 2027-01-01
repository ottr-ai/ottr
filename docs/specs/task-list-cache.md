# Task-list read cache (OTTR-1438, OTTR-1694)

## Goal

The idle board server must not burn a CPU core on store list reads. `ProjectStore.listTasks()`
(src/store.ts:5554) re-reads every task row's pages on each call; the server calls it for every
project on the 5 s scheduler tick (src/server.ts:1513), the 60 s supervisor tick, and the 1 s
state build. On the 2026-12-10 compose stack this read 577 MB/s with zero turns running.

## Measured facts (2026-12-10, real ottr store copy)

- tasks.db 157 MB; table `tasks` 2518 rows in 75 MB.
- Bytes per column: prompt 25.8 MB, diff_text 28.3 MB, details 6.6 MB, work_check_log 4.0 MB,
  report 2.0 MB, work_check_report 1.1 MB.
- `TASK_LIST_COLUMNS` omits diff_text, details, report, diff_files (`LIST_WIDE_COLUMNS`,
  src/store.ts:1424), but the columns it selects sit behind the wide columns in the physical row,
  so each list read walks their overflow pages. On the copy: list query 78 ms, `SELECT id FROM
  tasks` 0 ms.

Measured again on 2026-12-30 (OTTR-1694), with 8 to 10 running cards:

- The event loop stalled 2 to 17 s in each minute. The server read the whole table `tasks` of the
  ottr store (178 MB, 2942 rows) about one time in each second, although few rows changed.
- The first cache used a counter that moved for each statement with a write verb. So each write to
  `turns` or `events`, each update that matched no row, and each rollback caused a full read.
- One full read took 403 ms. 78 MB of it went to a temp file, because SQLite sorts rows of this
  width on the disk.

## Design (SQLite): the database notes the changed rows

1. `ProjectStore.open` makes two temp tables and three temp triggers after the migrations
   (`TASK_LIST_JOURNAL`, src/store.ts). The triggers write the id of each inserted, updated or
   deleted task row to `task_list_changes`. They fire for each write of this connection, whatever
   its SQL text is, and only for rows that really change.
2. `ProjectStore.listTasks()` keeps the raw list rows (the `TASK_LIST_COLUMNS` rows, before
   `toListedTask`). Each call reads the notes with one small query:
   - no note: it serves the cached rows;
   - up to `TASK_LIST_MAX_CHANGES` notes: it reads only these rows by id and joins them to the
     cached ones;
   - more notes: it reads the whole table.
   Then it deletes the notes and adds one to the read number in `task_list_reads`.
3. The cache holds the read number that it was built with. A rollback takes back the notes and the
   read number together with the task rows. So when a list read inside the failed transaction
   cached uncommitted rows, the numbers differ, and the next call reads the whole table. A
   transaction that did not cache anything new causes no read at all.
4. The queries have no ORDER BY. The store sorts in memory: `created_at`, then
   `insertion_ordinal`, both descending, as before.
5. `toListedTask` still runs per call, so every caller keeps today's fresh row objects: no shared
   mutable rows, no changed array identity. It parses `gate`, `work_check_log` and `sync_gate_log`
   at the first read of the property, because only the code for one card reads them. Measured on
   2027-01-01 with 6,400 cards: the parsing for all rows took a quarter of the main thread.
6. `ProjectStore.listTasksUncached()` is the same query and mapping without the cache. It is the
   property-test oracle and the benchmark baseline; product code does not call it.
7. The board build takes `session_title` and `title_source` from the same cached rows
   (`boardTitleFacts`), so it runs no query of its own for them.

The temp tables and triggers belong to the connection. They are not part of the schema, so there
is no migration, and a backup does not hold them.

## Design (PostgreSQL): the write counter

`PostgresDatabase` keeps the counter of the first version. `run()` and `exec()` move `dataRev` when
the statement text names a write verb (`isWriteSql`), and `rollback()` always moves it. A different
value causes a full read. The query keeps its ORDER BY. No board runs on PostgreSQL yet. When one
does, measure first.

Every read and write runs through `StoreQueue` (src/storeQueue.ts), so the steps of one
`listTasks()` call cannot interleave with a write.

## Invariants

- One writer per store. SQLite opens under `PRAGMA locking_mode = EXCLUSIVE` (src/dblock.ts):
  the store's connection is the only connection. PostgreSQL serves one server per schema; that is
  the same single-dispatcher assumption the scheduler already makes — two servers on one schema
  would race dispatch today, cache or no cache.
- Migrations rebuild `tasks` only at open, before the triggers exist; the cache starts empty.
  Later raw writes outside the store helpers (auditLeads.ts:111) fire the triggers too.
- No statement uses REPLACE on `tasks`. SQLite does not fire a delete trigger for a row that
  REPLACE removes because of a conflict with a different id.

## Prompt stays on list rows

List consumers read `prompt` off list rows: the dependabot prefix scan (src/app.ts:10184), the
grill merge (src/app.ts:13300), steer (src/app.ts:14077), the published state payload
(src/app.ts:14889). `work_check_log` (4.0 MB) is also a list requirement: `ListedTask.workCheckLog`
is parsed per row. The four wide columns are already off the path. A side-table move (task option
B) therefore has no remaining off-path column to move; it would only add the hard-stop-2
migration and parity burden. Rejected.

## Alternatives rejected

- Per-write-method invalidation: hand-enumerated invalidation sets are the OTTR-1379 regression
  class, and `auditLeads.ts` already writes task rows through a raw `db.run` outside the store
  helpers. The triggers need no enumeration and cover future writers.
- A counter that moves only for statements that can change task rows (the first version of
  OTTR-1694): it must judge SQL text, triggers and foreign keys. It grew to 880 lines with its own
  SQL parser, and each review found one more form. SQLite knows the changed rows exactly.
- Option B (move large columns to a side table): see "Prompt stays on list rows".

## Acceptance checks

1. Benchmark on a fixture store built with the real schema and 2518 rows whose per-column byte
   totals match the measured copy (prompt 25.8 MB, diff_text 28.3 MB, details 6.6 MB,
   work_check_log 4.0 MB, report 2.0 MB, work_check_report 1.1 MB): the steady-state cached list
   read pulls under 10% of the bytes the uncached list read pulls. scripts/bench-list-reads.ts.
   The live store volume is server-only (docs/WORKERS.md, serverDirFor); the turn container
   cannot reach it, so the fixture reproduces the measured shape instead of copying the file.
2. Property test (fast-check, fixed seed, 100 runs): after every op of a generated write sequence
   (create, update with varied patches, delete), cached `listTasks()` deep-equals
   `listTasksUncached()`. src/storeListCache.test.ts.
   The sequence also holds raw statements: an update of many rows, of no row, of the id and of
   `created_at`, and a delete, each also inside a transaction that fails after a list read.
3. Wrong-cache strengthening: after a write, deleting its note makes the cached read differ from
   the uncached one, and the next change of the row repairs it.
4. Read count: an update that matches no row, an insert into `events`, and a failed transaction
   without a new cached row cause no list query. A changed, a new and a deleted task cause one
   query for these rows. A rollback after a list read of the change causes one full read.
5. `dataRev` of the PostgreSQL driver: src/postgresDriver.test.ts, without a server.

## Non-goals

- Scheduler dispatch rules (task scope).
- What list rows carry; the 1 s publish payload; UI changes.

## Risks

- Cache memory: the big store's cached raw list rows hold prompt (25.8 MB) and work_check_log
  (4.0 MB): roughly 30-35 MB RSS per large project. Accepted; the server re-reads the same bytes
  every tick today.
- Each task write also inserts one or two small rows into a temp table. The next list read deletes
  them. A store that is never listed would collect them, but each open store is listed every 5 s.

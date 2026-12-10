# Task-list read cache (OTTR-1438)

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

## Design: driver-seam write counter + raw-row cache

1. Each driver class (`SQLiteDatabase`, `PostgresDatabase`) carries `dataRev: number`.
   `run()` and `exec()` bump it when the statement text names a write verb (word-boundary match:
   INSERT, UPDATE, DELETE, REPLACE, VACUUM, CREATE, ALTER, DROP, ATTACH, DETACH, REINDEX), and
   `rollback()` bumps unconditionally. `query().get()` and `query().all()` never bump. A missed
   bump is impossible for DML and DDL: their text must name the verb. A false positive (a verb
   inside a comment or a function name) only costs one extra rebuild.
2. `ProjectStore.listTasks()` keeps the raw list rows (the `TASK_LIST_COLUMNS` rows, before
   `toListedTask`) in a per-instance cache with the `dataRev` value it was built at. On a call it
   re-reads `this.db.dataRev`; an equal revision serves the cache, any other revision re-queries
   and re-caches. `toListedTask` still runs per call, so every caller keeps today's fresh row
   objects: no shared mutable rows, no changed array identity.
3. `ProjectStore.listTasksUncached()` is the same query and mapping without the cache. It is the
   property-test oracle and the benchmark baseline; product code does not call it.

Every read and write runs through `StoreQueue` (src/storeQueue.ts), so the revision check and the
rebuild of one `listTasks()` call cannot interleave with a write.

## Invariants

- One writer per store. SQLite opens under `PRAGMA locking_mode = EXCLUSIVE` (src/dblock.ts):
  the store's connection is the only connection. PostgreSQL serves one server per schema; that is
  the same single-dispatcher assumption the scheduler already makes — two servers on one schema
  would race dispatch today, cache or no cache.
- Migrations and backfills write `tasks` only at open, before the first list read; the cache
  starts empty. This covers the raw writes outside the store helpers too (auditLeads.ts:111),
  because the counter sits at the driver seam, not at the method level.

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
  helpers. The driver seam needs no enumeration and covers future writers.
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
3. Wrong-cache strengthening: after a write, rewinding `db.dataRev` (a simulated missed bump)
   makes the stale cached read differ from the uncached read; the test asserts the difference and
   that a real bump re-syncs. The property fails against this deliberately wrong cache.
4. Focused driver test without a PG server: `dataRev` bumps on write-shaped `run`/`exec` and on
   every `rollback()` (including a no-op rollback and a failing backend rollback), and not on
   reads (src/postgresDriver.test.ts pattern), mirrored for SQLite (src/sqliteDriver.test.ts).
   The store-level repro (a transaction that writes, reads the list inside itself, then throws)
   and the property's `failed-transaction` op pin the send-back 1 defect.

## Non-goals

- Scheduler dispatch rules (task scope).
- What list rows carry; the 1 s publish payload; UI changes.

## Risks

- Cache memory: the big store's cached raw list rows hold prompt (25.8 MB) and work_check_log
  (4.0 MB): roughly 30-35 MB RSS per large project. Accepted; the server re-reads the same bytes
  every tick today.
- A list read inside a transaction rebuilds the cache from uncommitted rows and stamps the
  post-write counter, so a rollback without a bump would leave it serving rows that were rolled
  back. Both drivers bump in `rollback()` before the backend call, so a failing rollback
  invalidates too; the queue's rollback hook (StoreQueue.transaction's only rollback path)
  reaches the drivers on every failure, and the swallowed no-op rollback costs one extra
  rebuild, never staleness.

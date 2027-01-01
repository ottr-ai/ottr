# SQLite and PostgreSQL schema parity

## Problem and current evidence

SQLite adds application columns when `ProjectStore.open` opens an existing database.
PostgreSQL must reach the same schema through its numbered project migrations.
A fresh-schema change alone does not upgrade an existing PostgreSQL database.

The upstream audit finds the requested provenance and alert changes in migration 4.
That step adds `tasks.source_issue`, fills issue and Jira references, and creates `code_scan_alert` with both indexes.
The existing real-driver test checks the three provenance results, prompt preservation, explicit-value preservation, and migration versions.
Its schema comparison covers the fresh project, but not the legacy project after upgrade.
The SQLite-only migration gate checks only the `pr_review` columns.

## Assumptions and boundaries

- The fully opened SQLite store defines application table and column names, not `SCHEMA` alone.
- Preserve every applied PostgreSQL step. Append a step only if the audit finds a missing schema change.
- Keep the exact comparison exceptions in `applicationSchemaDifferences`. Add no prefix exclusions.
- Preserve task prompts and explicit provenance values when migrations run again.
- Keep GitHub provenance ahead of Jira provenance when both reference one task.
- Keep each migration and its version record in one transaction.
- Use the existing isolated PostgreSQL fixture. Keep credentials in the environment and out of source and logs.
- Follow ADR 0017: PostgreSQL 19 is the tested major, and PostgreSQL 18 remains the minimum.
- Keep the connection test within majors 18 and 19. Refuse major 20 in that test.
- Supply the test service variables with each test command. Add no repository configuration for this worker.

The prompt gate suggested `MIN(id)` for multiple references.
Neither `issue_watch` nor `jira_imports` has an `id` column, so this task does not use that assumption.
Migration 4 uses an unordered scalar lookup for multiple references of the same kind.
This task does not change its applied selection policy or replace stored provenance.
No new backfill may use an unordered selection.

## Acceptance checks

- Compare every application table and column from a fully opened SQLite store with the executed PostgreSQL migration surface.
- Compare the real legacy-upgrade schema with the fresh PostgreSQL schema and the fully opened SQLite schema.
- Start the legacy scenario before migration 4 and seed issue, Jira, and plain tasks.
- Preserve their prompts and assert `source_issue` values `7`, `C-1`, and null.
- Set explicit provenance, run migrations again, and preserve that value.
- Assert exactly versions 1 through `projectMigrationCount` after upgrade and repeat application.
- Check both alert indexes and enforce the alert `skipped` constraint through the real driver.
- Prove that the parity gate detects a missing table or column. Use the existing fixed-seed property setup for generated schema differences.
- Run the PostgreSQL tests with an isolated `OTTR_TEST_PG_URL` and `OTTR_REQUIRE_PG_TESTS=1`.
- Check the connection test with version values below 18, within 18 and 19, and at the start of 20.
- Run `bun run check`, then `bun test --timeout=20000` with the same test variables.
- Acquire the host gate slot before the full suite. Release it after the run.

## Fork approach review

[Commit 6308001](https://github.com/AlfredApplejuice/ottr/commit/6308001898e0a6f456227aa008475c4cf16da828) supplies evidence of the upgrade risk.
Keep its additive-migration idea and its legacy-row test scenario.
Our upstream already implements both, so do not copy or duplicate those changes.
Reject its unrelated secret-scan exclusions and any claim that unordered `LIMIT 1` guarantees deterministic selection.

Add complete migration-surface coverage, upgraded-schema comparison, alert storage checks, and local test documentation in our own modules.
Use parameterized values and validated identifiers. Let migration and constraint errors reach the caller.
No UI changes affect the accessibility rules in `DESIGN.md`.
[ADR 0003](../adr/0003-tasks-db-additive-migrations.md) and [ADR 0013](../adr/0013-postgresql-backend-and-async-stores.md) remain unchanged.

## Non-goals

No new backend, schema rewrite, destructive migration, dependency, prompt change, deployment, or merge belongs to this task.
Do not run fork code or copy it verbatim.
Do not change secret-scan policy.

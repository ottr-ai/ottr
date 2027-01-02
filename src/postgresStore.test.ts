import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PostgresDatabase } from "./postgresDriver.ts";
import {
	type ApplicationSchema,
	applicationSchemaDifferences,
	globalMigrations,
	projectSchemaName,
} from "./postgresSchema.ts";
import {
	createPostgresFixture,
	type PostgresFixture,
	readPostgresTestConfig,
} from "./test/postgres.ts";
import fc from "./test/properties.ts";
import { spawnStoreChild } from "./test/storeChild.ts";

const root = mkdtempSync(join(tmpdir(), "postgres-stores-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const imports = `
import assert from "node:assert/strict";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { ProjectStore } from ${JSON.stringify(new URL("./store.ts", import.meta.url).href)};
import { GlobalStore } from ${JSON.stringify(new URL("./globalStore.ts", import.meta.url).href)};
import { getPostgresDatabase, closePostgresBackend } from ${JSON.stringify(new URL("./postgresDriver.ts", import.meta.url).href)};
import { applyPostgresMigrations, projectMigrationCount, projectMigrations, projectSchemaName, reseedPostgresIdentities } from ${JSON.stringify(new URL("./postgresSchema.ts", import.meta.url).href)};
import { deploymentQuestionRecovery } from ${JSON.stringify(new URL("./test/deploymentQuestions.ts", import.meta.url).href)};
`;

// These exact scenarios run in fresh processes for both backend selections.
const scenarios = String.raw`
const project = join(root, 'Mixed CASE λ project');
const global = await GlobalStore.open(root);
let store = await ProjectStore.init(project);
const db = store.db;
try {
  await deploymentQuestionRecovery(join(root, 'deployment-question-recovery'));
  await global.set('unicode', { text: "O'Brien λ\n", flag: false, empty: null });
  assert.deepEqual(await global.get('unicode'), { text: "O'Brien λ\n", flag: false, empty: null });
  await Promise.all(Array.from({ length: 8 }, () => global.update('counter', value => (value ?? 0) + 1)));
  assert.equal(await global.get('counter'), 8);
  // OTTR-1387 gate slot: acquire, queue, claim, and release on the global store,
  // the same sequence on both engines. Timestamps stay pinned, so the FIFO order
  // and the positions are exact.
  const gateNow = 4294967296130;
  assert.deepEqual(await global.gateSlotAcquire({ project, task: 'z-first', turn: 51, class: 'suite', now: gateNow }), { status: 'granted' });
  // A second acquire while held queues with position 2: the holder is first place.
  assert.deepEqual(await global.gateSlotAcquire({ project, task: 'a-second', turn: 52, class: 'mutation', now: gateNow + 1 }), { status: 'queued', position: 2 });
  assert.deepEqual(await global.gateSlotAcquire({ project: 'gate other', task: 'g-third', turn: 53, class: 'suite', now: gateNow + 2 }), { status: 'queued', position: 3 });
  assert.deepEqual(await global.gateSlotView(), {
    holder: { project, task: 'z-first', turn: 51, class: 'suite', acquiredAt: gateNow },
    queue: [
      { slotId: 'host', project, task: 'a-second', turn: 52, class: 'mutation', mode: 'poll', requestedAt: gateNow + 1, claimedAt: null },
      { slotId: 'host', project: 'gate other', task: 'g-third', turn: 53, class: 'suite', mode: 'poll', requestedAt: gateNow + 2, claimedAt: null },
    ],
  });
  // The holding turn re-acquires idempotently, without queueing again.
  assert.deepEqual(await global.gateSlotAcquire({ project, task: 'z-first', turn: 51, class: 'suite', now: gateNow + 3 }), { status: 'granted' });
  // Release matches the exact (project, task, turn); a stale identity frees nothing,
  // and a release never promotes — the queue advances by claim, sweep, or re-acquire.
  assert.deepEqual(await global.gateSlotRelease(project, 'z-first', 999, gateNow + 4), { freed: false });
  assert.deepEqual(await global.gateSlotRelease(project, 'z-first', 51, gateNow + 4), { freed: true });
  assert.deepEqual((await global.gateSlotView()).holder, null);
  assert.deepEqual((await global.gateSlotView()).queue.map(row => row.task), ['a-second', 'g-third']);
  // A non-holder release changes nothing.
  assert.deepEqual(await global.gateSlotRelease(project, 'z-first', 51, gateNow + 5), { freed: false });
  // A live poll waiter's own next acquire grants: its row is the head and the slot is free.
  assert.deepEqual(await global.gateSlotAcquire({ project, task: 'a-second', turn: 52, class: 'mutation', now: gateNow + 6 }), { status: 'granted' });
  assert.deepEqual((await global.gateSlotView()).holder, { project, task: 'a-second', turn: 52, class: 'mutation', acquiredAt: gateNow + 6 });
  // The board-queue fallback: the stamp keeps the oldest requestedAt (the place)
  // and refreshes the row's turn id.
  await global.gateSlotQueueStamp({ project, task: 'g-queued', turn: 54, class: 'suite', now: gateNow + 6 });
  await global.gateSlotQueueStamp({ project: 'gate other', task: 'g-third', turn: 99, class: 'mutation', now: gateNow + 7 });
  assert.deepEqual((await global.gateSlotView()).queue.map(row => [row.task, row.mode, row.requestedAt, row.turn, row.class]), [
    ['g-third', 'queue', gateNow + 2, 99, 'mutation'],
    ['g-queued', 'queue', gateNow + 6, 54, 'suite'],
  ]);
  assert.deepEqual(await global.gateSlotRelease(project, 'a-second', 52, gateNow + 8), { freed: true });
  assert.deepEqual((await global.gateSlotView()).holder, null);
  // The queue advances by claiming the live head (the CAS the service calls).
  assert.deepEqual(await global.gateSlotClaimHead('gate other', 'g-third', gateNow + 8), { claimed: true });
  assert.deepEqual((await global.gateSlotView()).queue[0].claimedAt, gateNow + 8);
  // Claim expiry: a fresh claim survives the sweep, an old one unclaims.
  assert.deepEqual(await global.gateSlotClaimExpire(gateNow + 9, 600_000), []);
  assert.deepEqual(await global.gateSlotClaimExpire(gateNow + 600_010, 600_000), ['gate other/g-third']);
  assert.deepEqual((await global.gateSlotView()).queue[0].claimedAt, null);
  // The sweep drops entries whose run is not live, re-validated at commit time
  // against the row's current turn AND mode; drop removes every row of a task.
  await global.gateSlotSweep([{ project: 'gate other', task: 'g-third', turn: 99, mode: 'queue' }]);
  assert.deepEqual((await global.gateSlotView()).queue.map(row => row.task), ['g-queued']);
  await global.gateSlotDropTask(project, 'g-queued');
  assert.deepEqual(await global.gateSlotView(), { holder: null, queue: [] });
  // OTTR-1456 operator rule: a queue-mode head whose claim is more than 60
  // seconds old hands the free gate to the first poll waiter; the head row
  // keeps its place. The same sequence runs on both engines.
  const staleAt = gateNow + 20;
  await global.gateSlotQueueStamp({ project, task: 'stale-head', turn: 61, class: 'suite', now: staleAt });
  assert.deepEqual(await global.gateSlotClaimHead(project, 'stale-head', staleAt + 1), { claimed: true });
  assert.deepEqual(await global.gateSlotAcquire({ project, task: 'stale-poll', turn: 62, class: 'suite', now: staleAt + 2 }), { status: 'queued', position: 2 });
  assert.deepEqual(await global.gateSlotAcquire({ project, task: 'stale-poll', turn: 62, class: 'suite', now: staleAt + 1 + 59_000 }), { status: 'queued', position: 2 });
  assert.deepEqual(await global.gateSlotAcquire({ project, task: 'stale-poll', turn: 62, class: 'suite', now: staleAt + 1 + 61_000 }), { status: 'granted' });
  assert.deepEqual(await global.gateSlotView(), {
    holder: { project, task: 'stale-poll', turn: 62, class: 'suite', acquiredAt: staleAt + 1 + 61_000 },
    queue: [
      { slotId: 'host', project, task: 'stale-head', turn: 61, class: 'suite', mode: 'queue', requestedAt: staleAt, claimedAt: staleAt + 1 },
    ],
  });
  assert.deepEqual(await global.gateSlotRelease(project, 'stale-poll', 62, 0), { freed: true });
  assert.deepEqual(await global.gateSlotAcquire({ project, task: 'stale-head', turn: 61, class: 'suite', now: staleAt + 1 + 62_000 }), { status: 'granted' });
  assert.deepEqual(await global.gateSlotRelease(project, 'stale-head', 61, 0), { freed: true });
  assert.deepEqual(await global.gateSlotView(), { holder: null, queue: [] });
  await store.setSettings({ displayName: 'λ', maxParallel: 4, copyExtra: ["O'Brien"] });
  await store.setSettings({ displayName: 'changed' });
  assert.equal((await store.getSettings()).displayName, 'changed');
  assert.equal((await store.getSettings()).maxParallel, 4);
  const first = await store.createTask("O'Brien λ\nprompt", null, 'work', 'z-first');
  const second = await store.createTask('second', null, 'work', 'a-second');
  assert.equal(first.id, 'z-first');
  assert.equal(first.prompt, "O'Brien λ\nprompt");
  assert.equal(first.revision, 1);
  assert.deepEqual(first.videos, []);
  const videos = [{ name: 'a'.repeat(64) + '.mp4', description: "O'Brien's camera turns λ." }];
  await store.updateTask(first.id, {
    videos,
    images: ['λ.png', "O'Brien.png"], research: true, starred: true,
    queuedAt: null, report: 'committed',
  });
  await store.transaction(() => db.run('UPDATE tasks SET created_at = ? WHERE id = ?', [4294967296123, first.id]));
  const values = await store.getTask(first.id);
  assert.equal(values.createdAt, 4294967296123);
  assert.equal(values.queuedAt, null);
  assert.equal(values.research, true);
  assert.equal(values.starred, true);
  assert.deepEqual(values.images, ['λ.png', "O'Brien.png"]);
  const beforeRevision = values.revision;
  const update = await store.updateTaskIfCurrent(first.id, { state: 'running' }, beforeRevision);
  const conflict = await store.updateTaskIfCurrent(first.id, { state: 'idle' }, beforeRevision);
  assert.equal(update.ok, true);
  assert.equal(conflict.ok, false);
  assert.equal((await store.getTask(first.id)).state, 'running');
  // OTTR-1776 (docs/specs/project-supervisor.md part 2): dependsWhy round trip and
  // write belt on both engines. A row created without reasons reads as "no reasons"
  // (null), the stored map survives, and the belt prunes reasons whose id left
  // dependsOn — a patch's stray id, then the whole map when the list empties.
  assert.equal((await store.getTask(second.id)).dependsWhy, null);
  const why = { [second.id]: { kind: 'result', text: "Needs second's result." } };
  await store.updateTask(first.id, { dependsOn: [second.id], dependsWhy: why });
  assert.deepEqual((await store.getTask(first.id)).dependsWhy, why);
  await store.updateTask(first.id, { dependsWhy: { stray: { kind: 'order', text: 'x' } } });
  assert.equal((await store.getTask(first.id)).dependsWhy, null);
  await store.updateTask(first.id, { dependsOn: [second.id], dependsWhy: why });
  assert.deepEqual((await store.getTask(first.id)).dependsWhy, why);
  await store.updateTask(first.id, { dependsOn: [second.id] });
  assert.deepEqual((await store.getTask(first.id)).dependsWhy, why);
  await store.updateTask(first.id, { dependsOn: [] });
  assert.equal((await store.getTask(first.id)).dependsWhy, null);
  const events = await store.events();
  assert.equal(events.filter(event => event.kind === 'create').length, 2);
  assert.equal(events.filter(event => event.kind === 'state' && event.from === 'queued' && event.to === 'running').length, 1);
  // OTTR-1701 send-back: researchReports filters the rows inside the query on
  // both engines. The PostgreSQL branch once read every task's report
  // unfiltered, so a state build on a large store transferred the whole
  // history. The capture holds the last statement the method issued. It sits
  // after the create-event count above: the card must not join that list.
  const researchCard = await store.createTask('research a');
  await store.updateTask(researchCard.id, { research: true, report: 'report a' });
  let lastReportSql = '';
  const rawStoreQuery = store.db.query.bind(store.db);
  store.db.query = (text) => {
    lastReportSql = String(text);
    return rawStoreQuery(text);
  };
  assert.deepEqual((await store.researchReports([researchCard.id])).get(researchCard.id), 'report a');
  assert.match(lastReportSql, /WHERE/);
  store.db.query = rawStoreQuery;
  const turn = await store.startTurn(first.id, 'work', 'turn λ', null, null, null, null, null, null, 4294967296124);
  const nextTurn = await store.startTurn(first.id, 'merge', 'next turn', null);
  assert.ok(nextTurn.id > turn.id);
  assert.equal((await store.listTurns(first.id))[0].id, turn.id);
  await store.finishTurnState(turn.id, { endedAt: 4294967296125, exitCode: 0, error: 'synthetic failure' });
  assert.equal((await store.events()).filter(event => event.kind === 'error' && event.detail === 'synthetic failure').length, 1);
  assert.equal((await store.listTurns(first.id))[0].endedAt, 4294967296125);
  // lastSettledTurn ships batched now: the newest settled turn rides boardCardFacts.
  assert.equal((await store.boardCardFacts()).turns.get(first.id)?.settled?.exitCode, 0);
  const cost = 0.123456789012345;
  await store.transaction(() => db.run('UPDATE turns SET cost = ?, tokens_in = ? WHERE id = ?', [cost, 4294967296123, turn.id]));
  assert.equal((await store.perfFacts()).turns[0].cost, cost);
  const run = await store.startPrRun(12, 'head-λ', 4294967296123);
  assert.ok((await store.startPrRun(12, 'other-head', 4294967296124)) > run);
  const finding = { prompt: 'finding λ', model: null, rank: null, security: null };
  await store.appendReviewFinding(first.id, finding);
  await store.appendReviewFinding(first.id, finding);
  assert.equal((await store.listReviewFindings(first.id)).length, 1);
  const beforeTasks = (await store.listTasks()).length;
  const beforeEvents = (await store.events()).length;
  const rollback = new Error('application rollback');
  await assert.rejects(store.transaction(async () => {
    await store.createTask('must roll back');
    await store.transaction(async () => {
      await store.updateTask(first.id, { report: 'rolled back' });
    });
    throw rollback;
  }), error => error === rollback);
  assert.equal((await store.listTasks()).length, beforeTasks);
  assert.equal((await store.events()).length, beforeEvents);
  assert.equal(await store.getTaskReport(first.id), 'committed');
  await store.transaction(async () => {
    await store.transaction(async () => store.updateTask(first.id, { title: 'nested commit' }));
  });
  assert.equal((await store.getTask(first.id)).title, 'nested commit');
  for (const fail of [false, true]) {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const writer = store.transaction(async () => {
      await store.updateTask(first.id, { report: 'inside' });
      entered.resolve();
      await release.promise;
      if (fail) throw rollback;
    });
    const outcome = writer.catch(error => error);
    await entered.promise;
    let observed = false;
    const outsider = store.getTaskReport(first.id).then(value => { observed = true; return value; });
    const unrelated = store.createTask('outside transaction');
    // Fake timers cannot complete real driver I/O before the held transaction resumes.
    await Bun.sleep(10);
    assert.equal(observed, false);
    release.resolve();
    assert.equal(await outcome, fail ? rollback : undefined);
    assert.equal(await outsider, fail ? 'committed' : 'inside');
    await unrelated;
    await store.updateTask(first.id, { report: 'committed' });
  }
  await assert.rejects(store.transaction(async () => {
    await db.run("INSERT INTO tasks (id, stage, state, created_at, updated_at) VALUES (?, 'invalid', 'queued', 1, 1)", ['invalid-stage']);
  }));
  assert.equal(await store.getTask('invalid-stage'), null);
  const beforeInvalidUpdate = await store.getTask(first.id);
  await assert.rejects(store.transaction(async () => {
    let rejected = false;
    try { await store.updateTask(first.id, { state: 'invalid' }); } catch { rejected = true; }
    assert.equal(rejected, true);
    await store.createTask('must not escape poisoned transaction');
  }));
  assert.equal((await store.getTask(first.id)).revision, beforeInvalidUpdate.revision);
  await store.createTask('usable after definite constraint rollback');
  const tieA = await store.createTask('tie A', null, 'work', 'z-tie-first');
  const tieB = await store.createTask('tie B', null, 'work', 'a-tie-second');
  await store.transaction(async () => {
    await db.run('UPDATE tasks SET created_at = ? WHERE id = ?', [9000000000000, tieA.id]);
    await db.run('UPDATE tasks SET created_at = ? WHERE id = ?', [9000000000000, tieB.id]);
  });
  assert.deepEqual((await store.listTasks()).slice(0, 2).map(task => task.id), [tieB.id, tieA.id]);
  const ordinal = await db.query('SELECT insertion_ordinal FROM tasks WHERE id = ?').get(tieB.id);
  await store.transaction(() => db.run('DELETE FROM tasks WHERE id = ?', [tieB.id]));
  await store.close();
  store = await ProjectStore.open(project);
  assert.equal(await store.getTaskReport(first.id), 'committed');
  assert.deepEqual((await store.getTask(first.id)).videos, videos);
  assert.equal((await store.listTurns(first.id))[0].id, turn.id);
  const afterDelete = await store.createTask('after deleted maximum', null, 'work', 'b-tie-third');
  await store.transaction(() => store.db.run('UPDATE tasks SET created_at = ? WHERE id = ?', [9000000000000, afterDelete.id]));
  const afterOrdinal = await store.db.query('SELECT insertion_ordinal FROM tasks WHERE id = ?').get(afterDelete.id);
  assert.ok(BigInt(afterOrdinal.insertion_ordinal) > BigInt(ordinal.insertion_ordinal));
  assert.deepEqual((await store.listTasks()).slice(0, 2).map(task => task.id), [afterDelete.id, tieA.id]);
  const postgresSchemaQuery = 'SELECT table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema = ? ORDER BY table_name, ordinal_position';
  const schemaRows = backend === 'postgres'
    ? await store.db.query(postgresSchemaQuery).all(store.db.schema)
    : await (async () => {
      const tables = await store.db.query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all();
      const rows = [];
      for (const table of tables) {
        assert.match(table.name, /^[a-z_]+$/);
        for (const column of await store.db.query('PRAGMA table_info("' + table.name + '")').all())
          rows.push({ table_name: table.name, column_name: column.name, data_type: column.type, is_nullable: column.notnull === 0 && column.pk === 0 ? 'YES' : 'NO', column_default: column.dflt_value });
      }
      return rows;
    })();
  const postgresIndexQuery = 'SELECT i.indexname, i.indexdef FROM pg_catalog.pg_indexes i JOIN pg_catalog.pg_class c ON c.relname = i.indexname JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace AND n.nspname = i.schemaname LEFT JOIN pg_catalog.pg_constraint con ON con.conindid = c.oid WHERE i.schemaname = ? AND i.tablename = ? AND con.oid IS NULL ORDER BY i.indexname';
  const indexRows = backend === 'postgres'
    ? (await store.db.query(postgresIndexQuery).all(store.db.schema, 'code_scan_alert')).map(row => ({ name: row.indexname, sql: row.indexdef }))
    : await store.db.query("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'code_scan_alert' AND sql IS NOT NULL ORDER BY name").all();
  // The global schema rides the same parity comparison: kv, the two OTTR-1387
  // gate slot tables, and the OTTR-1681 api_keys table must expose identical
  // table and column names on both engines.
  // SQLite holds tracker.db under its exclusive lock, so the snapshot goes through
  // the public backupTo (VACUUM INTO) and the copy is read unlocked.
  const globalSchemaRows = backend === 'postgres'
    ? await (async () => {
      const globalDb = await getPostgresDatabase('ottr_global');
      try {
        return await globalDb.query('SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = ? ORDER BY table_name, ordinal_position').all(globalDb.schema);
      } finally { await globalDb.close(); }
    })()
    : await (async () => {
      const snapshot = join(root, 'global-schema-snapshot.db');
      await global.backupTo(snapshot);
      const raw = new Database(snapshot);
      try {
        const tables = await raw.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
        const rows = [];
        for (const table of tables)
          for (const column of await raw.query('PRAGMA table_info("' + table.name + '")').all())
            rows.push({ table_name: table.name, column_name: column.name });
        return rows;
      } finally { raw.close(); }
    })();
  const legacySchemas = [];
  if (backend === 'postgres') {
    // Each prefix predates migration 4's provenance backfill.
    for (const prefix of [1, 2, 3]) {
      const upgradeDb = await getPostgresDatabase(projectSchemaName('legacy migration upgrade ' + prefix));
      try {
        await upgradeDb.exec('CREATE SCHEMA "' + upgradeDb.schema + '"');
        await applyPostgresMigrations(upgradeDb, projectMigrations.slice(0, prefix));
        await upgradeDb.createQueue().transaction(async () => {
          for (const id of ['legacy-issue', 'legacy-jira', 'legacy-plain'])
            await upgradeDb.run('INSERT INTO tasks (id, prompt, stage, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)', [id, 'preserved prompt', 'todo', 'queued', 1, 1]);
          await upgradeDb.run('INSERT INTO issue_watch (number, task_id, filed_at) VALUES (?, ?, ?)', [7, 'legacy-issue', 1]);
          await upgradeDb.run('INSERT INTO jira_imports (site, issue_key, task_id, filed_at) VALUES (?, ?, ?, ?)', ['jira.example.com', 'C-1', 'legacy-jira', 1]);
          await upgradeDb.run('INSERT INTO jira_imports (site, issue_key, task_id, filed_at) VALUES (?, ?, ?, ?)', ['jira.example.com', 'C-2', 'legacy-issue', 1]);
        });
        await applyPostgresMigrations(upgradeDb, projectMigrations);
        const expectedVersions = Array.from({ length: projectMigrationCount }, (_, index) => ({ version: index + 1 }));
        assert.deepEqual(Array.from(await upgradeDb.query('SELECT version FROM schema_migrations ORDER BY version').all()), expectedVersions);
        const legacyTasks = [
          { id: 'legacy-issue', prompt: 'preserved prompt', source_issue: '7', videos: '[]' },
          { id: 'legacy-jira', prompt: 'preserved prompt', source_issue: 'C-1', videos: '[]' },
          { id: 'legacy-plain', prompt: 'preserved prompt', source_issue: null, videos: '[]' },
        ];
        const taskQuery = 'SELECT id, prompt, source_issue, videos FROM tasks ORDER BY id';
        assert.deepEqual(Array.from(await upgradeDb.query(taskQuery).all()), legacyTasks);
        const alert = {
          number: 17, rule: 'rule λ', task_id: 'legacy-issue', severity: 'high',
          path: "src/O'Brien.ts", line: 4294967296123,
          url: 'https://github.com/example/repo/security/code-scanning/17',
          message: "O'Brien λ\nalert", filed_at: 4294967296124, card_filed_at: 4294967296125,
        };
        await upgradeDb.run(
          'INSERT INTO code_scan_alert (number, rule, task_id, severity, path, line, url, message, filed_at, card_filed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          [alert.number, alert.rule, alert.task_id, alert.severity, alert.path, alert.line, alert.url, alert.message, alert.filed_at, alert.card_filed_at],
        );
        const alertQuery = upgradeDb.query('SELECT * FROM code_scan_alert WHERE number = ?');
        assert.deepEqual(await alertQuery.get(alert.number), { ...alert, skipped: 0 });
        await upgradeDb.run('UPDATE code_scan_alert SET skipped = ? WHERE number = ?', [1, alert.number]);
        assert.deepEqual(await alertQuery.get(alert.number), { ...alert, skipped: 1 });
        for (const skipped of [-1, 2, null]) {
          await assert.rejects(upgradeDb.run('UPDATE code_scan_alert SET skipped = ? WHERE number = ?', [skipped, alert.number]));
          assert.deepEqual(await alertQuery.get(alert.number), { ...alert, skipped: 1 });
        }
        await upgradeDb.run('UPDATE tasks SET source_issue = ? WHERE id = ?', ['explicit-source', 'legacy-issue']);
        await applyPostgresMigrations(upgradeDb, projectMigrations);
        legacyTasks[0].source_issue = 'explicit-source';
        assert.deepEqual(Array.from(await upgradeDb.query(taskQuery).all()), legacyTasks);
        assert.deepEqual(Array.from(await upgradeDb.query('SELECT version FROM schema_migrations ORDER BY version').all()), expectedVersions);
        legacySchemas.push({
          prefix,
          schemaRows: await upgradeDb.query(postgresSchemaQuery).all(upgradeDb.schema),
          indexRows: (await upgradeDb.query(postgresIndexQuery).all(upgradeDb.schema, 'code_scan_alert')).map(row => ({ name: row.indexname, sql: row.indexdef })),
        });
      } finally { await upgradeDb.close(); }
    }
    // OTTR-1252: the lead-wait step converges a pre-marker schema's undecided
    // backlog leads into the waiting form and leaves decided rows alone — a
    // confirmed result, a refuted lead, or the operator's applies answer
    // (marker in the prompt) is normal work; never-validated, still-blocked
    // and unanswered deployment leads wait. The newest outcome rules, read
    // per row from the details' last Validated-by segment.
    const leadDb = await getPostgresDatabase(projectSchemaName('legacy lead upgrade'));
    try {
      await leadDb.exec('CREATE SCHEMA "' + leadDb.schema + '"');
      // Every step before the lead-wait step (version 8); later steps add columns only.
      await applyPostgresMigrations(leadDb, projectMigrations.slice(0, 7));
      await leadDb.createQueue().transaction(async () => {
        await leadDb.run("INSERT INTO tasks (id, title, prompt, stage, state, kind, created_at, updated_at, follow_up_of) VALUES ('legacy-lead', 'lead card', 'Needs validation: suspicious retry loop', 'backlog', 'idle', 'work', 100, 500, 'legacy-review')");
        await leadDb.run("INSERT INTO tasks (id, title, prompt, stage, state, kind, created_at, updated_at, follow_up_of, validated_at, details) VALUES ('legacy-parked', 'parked confirmed lead', 'Needs validation: confirmed finding', 'backlog', 'idle', 'work', 200, 600, 'legacy-review', 700, E'Unverified lead from review legacy-review.\\nValidated by validation run #9 on 2026-11-20: confirmed.')");
        await leadDb.run("INSERT INTO tasks (id, title, prompt, stage, state, kind, created_at, updated_at, follow_up_of) VALUES ('legacy-answered', 'parked answered lead', E'Needs validation: proxy header\\nThe user answered the review''s question: Applies', 'backlog', 'idle', 'work', 300, 650, 'legacy-review')");
        await leadDb.run("INSERT INTO tasks (id, title, prompt, stage, state, kind, created_at, updated_at, follow_up_of, validated_at, details) VALUES ('legacy-blocked', 'parked blocked lead', 'Needs validation: flaky retry loop', 'backlog', 'idle', 'work', 400, 700, 'legacy-review', 750, E'Unverified lead from review legacy-review.\\nValidated by validation run #10 on 2026-11-21: still blocked — no retry control.')");
        await leadDb.run("INSERT INTO tasks (id, title, prompt, stage, state, kind, created_at, updated_at, follow_up_of, validated_at, details) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", ['legacy-quoted', 'quoted answer text', 'Needs validation: the report quotes The user answered the review.', 'backlog', 'idle', 'work', 450, 710, 'legacy-review', 751, 'Unverified lead.\nValidated by validation run #old on 2026-11-21: still blocked — no retry control.']);
        await leadDb.run("UPDATE tasks SET state = 'needs_you', needs_reason = ?, asked = ? WHERE id = 'legacy-quoted'", [
          'Wants your answer: 1 question',
          JSON.stringify([{ question: 'Which file?', options: [], multi: false, recommended: null, text: true }]),
        ]);
        await leadDb.run("INSERT INTO tasks (id, title, prompt, stage, state, kind, created_at, updated_at) VALUES ('legacy-plain', 'plain card', 'Fix the login redirect', 'backlog', 'idle', 'work', 500, 800)");
        await leadDb.run("INSERT INTO tasks (id, title, prompt, stage, state, kind, created_at, updated_at, follow_up_of) VALUES ('legacy-valcard', 'validation run', 'Batch validation of 2 lead(s) of review.', 'done', 'idle', 'validation', 600, 850, 'legacy-review')");
        // The grilled leads: a later grill replaced their details with its
        // report and wiped the outcome segments, but the recorded findings
        // survive — blocked waits again, confirmed stays decided work.
        await leadDb.run("INSERT INTO tasks (id, title, prompt, stage, state, kind, created_at, updated_at, follow_up_of, validated_at, details) VALUES ('legacy-grilled-blocked', 'grilled blocked lead', 'Needs validation: flaky retry loop', 'backlog', 'idle', 'work', 700, 900, 'legacy-review', 910, 'Grilled definition of ready')");
        await leadDb.run("INSERT INTO tasks (id, title, prompt, stage, state, kind, created_at, updated_at, follow_up_of, validated_at, details) VALUES ('legacy-grilled-confirmed', 'grilled confirmed lead', 'Needs validation: confirmed finding', 'backlog', 'idle', 'work', 800, 950, 'legacy-review', 920, 'Grilled definition of ready')");
        await leadDb.run("INSERT INTO review_findings (card_id, prompt, created_at) VALUES ('legacy-valcard', 'Validation: #legacy-dup-keep confirmed', 940)");
        await leadDb.run("INSERT INTO review_findings (card_id, prompt, created_at) VALUES ('legacy-valcard', 'Validation: #legacy-dup-keep blocked', 950)");
        await leadDb.run("INSERT INTO review_findings (card_id, prompt, created_at) VALUES ('legacy-valcard', 'Validation: #legacy-grilled-blocked blocked', 900)");
        await leadDb.run("INSERT INTO review_findings (card_id, prompt, created_at) VALUES ('legacy-valcard', 'Validation: #legacy-grilled-blocked confirmed', 915)");
        await leadDb.run("INSERT INTO review_findings (card_id, prompt, created_at) VALUES ('legacy-valcard', 'Validation: #legacy-grilled-confirmed confirmed', 910)");
        // A foreign review's run never decides a lead: its newer confirmation
        // cannot unlock the blocked lead, its newer blocked result cannot lock
        // the confirmed one.
        await leadDb.run("INSERT INTO tasks (id, title, prompt, stage, state, kind, created_at, updated_at, follow_up_of) VALUES ('legacy-foreign-review', 'foreign review', 'Foreign review of the case.', 'done', 'idle', 'review', 600, 600, NULL)");
        await leadDb.run("INSERT INTO tasks (id, title, prompt, stage, state, kind, created_at, updated_at, follow_up_of) VALUES ('legacy-foreign-run', 'foreign validation run', 'Batch validation of 2 lead(s).', 'done', 'idle', 'validation', 600, 610, 'legacy-foreign-review')");
        await leadDb.run("INSERT INTO tasks (id, title, prompt, stage, state, kind, created_at, updated_at, follow_up_of, validated_at, details) VALUES ('legacy-foreign-wait', 'foreign confirmed lead', 'Needs validation: foreign confirmation case', 'backlog', 'idle', 'work', 700, 1000, 'legacy-review', 940, 'Grilled definition of ready')");
        await leadDb.run("INSERT INTO tasks (id, title, prompt, stage, state, kind, created_at, updated_at, follow_up_of, validated_at, details) VALUES ('legacy-foreign-keep', 'foreign blocked lead', 'Needs validation: foreign blocked case', 'backlog', 'idle', 'work', 750, 1010, 'legacy-review', 945, 'Grilled definition of ready')");
        await leadDb.run("INSERT INTO review_findings (card_id, prompt, created_at) VALUES ('legacy-foreign-run', 'Validation: #legacy-foreign-wait confirmed', 960)");
        await leadDb.run("INSERT INTO review_findings (card_id, prompt, created_at) VALUES ('legacy-foreign-run', 'Validation: #legacy-foreign-keep blocked', 970)");
        // The lead's own review still records the deciding results.
        await leadDb.run("INSERT INTO review_findings (card_id, prompt, created_at) VALUES ('legacy-valcard', 'Validation: #legacy-foreign-wait blocked', 640)");
        await leadDb.run("INSERT INTO review_findings (card_id, prompt, created_at) VALUES ('legacy-valcard', 'Validation: #legacy-foreign-keep confirmed', 650)");
        // Within one run the first result per lead rules: the blocked first
        // result with a later same-run confirmed duplicate still waits.
        await leadDb.run("INSERT INTO tasks (id, title, prompt, stage, state, kind, created_at, updated_at, follow_up_of, validated_at, details) VALUES ('legacy-dup-keep', 'duplicate confirmed lead', 'Needs validation: duplicate confirmed result', 'backlog', 'idle', 'work', 850, 960, 'legacy-review', 930, 'Grilled definition of ready')");
      });
      await applyPostgresMigrations(leadDb, projectMigrations);
      assert.deepEqual(Array.from(await leadDb.query("SELECT id, stage, state, waits_validation, queued_at, validated_at FROM tasks WHERE id IN ('legacy-answered', 'legacy-blocked', 'legacy-dup-keep', 'legacy-foreign-keep', 'legacy-foreign-wait', 'legacy-grilled-blocked', 'legacy-grilled-confirmed', 'legacy-lead', 'legacy-parked', 'legacy-plain') ORDER BY id").all()), [
        { id: 'legacy-answered', stage: 'backlog', state: 'idle', waits_validation: 0, queued_at: null, validated_at: null },
        // legacy-blocked carries its blocked outcome only as a details segment
        // (no recorded finding): the reset reads the segment too (OTTR-1252
        // send-back 7), so the convergence waits on it and Validate now's
        // scoped reset can still unlock it.
        { id: 'legacy-blocked', stage: 'todo', state: 'queued', waits_validation: 1, queued_at: 700, validated_at: 750 },
        { id: 'legacy-dup-keep', stage: 'backlog', state: 'idle', waits_validation: 0, queued_at: null, validated_at: 930 },
        { id: 'legacy-foreign-keep', stage: 'backlog', state: 'idle', waits_validation: 0, queued_at: null, validated_at: 945 },
        { id: 'legacy-foreign-wait', stage: 'todo', state: 'queued', waits_validation: 1, queued_at: 1000, validated_at: 940 },
        { id: 'legacy-grilled-blocked', stage: 'todo', state: 'queued', waits_validation: 1, queued_at: 900, validated_at: 910 },
        { id: 'legacy-grilled-confirmed', stage: 'backlog', state: 'idle', waits_validation: 0, queued_at: null, validated_at: 920 },
        { id: 'legacy-lead', stage: 'todo', state: 'queued', waits_validation: 1, queued_at: 500, validated_at: null },
        { id: 'legacy-parked', stage: 'backlog', state: 'idle', waits_validation: 0, queued_at: null, validated_at: 700 },
        { id: 'legacy-plain', stage: 'backlog', state: 'idle', waits_validation: 0, queued_at: null, validated_at: null },
      ]);
      assert.deepEqual(await leadDb.query("SELECT stage, state, waits_validation, queued_at, validated_at, needs_reason, asked FROM tasks WHERE id = 'legacy-quoted'").get(), {
        stage: 'todo', state: 'queued', waits_validation: 1, queued_at: 710, validated_at: 751, needs_reason: null, asked: null,
      });
      await applyPostgresMigrations(leadDb, projectMigrations);
      assert.deepEqual(Array.from(await leadDb.query("SELECT stage, queued_at FROM tasks WHERE id = 'legacy-lead'").all()), [
        { stage: 'todo', queued_at: 500 },
      ]);
    } finally { await leadDb.close(); }
    const snapshot = join(root, 'must-not-exist', 'backup.db');
    await assert.rejects(store.backupTo(snapshot));
    await assert.rejects(global.backupTo(snapshot));
    assert.equal(existsSync(join(root, 'must-not-exist')), false);
	const projectDb = store.db;
	// The store's own migrations occupy versions 1..projectMigrationCount, so
	// the rollback probes run on the next free version: a probe step whose
	// version is already recorded looks applied and silently skips.
	const probeBase = Array.from({ length: projectMigrationCount }, () => async () => {});
	const probeVersion = projectMigrationCount + 1;
	const failure = new Error('failed migration step');
	await assert.rejects(applyPostgresMigrations(projectDb, [...probeBase, async migrationDb => {
		await migrationDb.exec('CREATE TABLE migration_rollback_probe (id bigint PRIMARY KEY)');
		await migrationDb.run("UPDATE settings SET value = 'changed' WHERE key = 'task-insertion-ordinal'");
		throw failure;
	}]), error => error === failure);
	assert.equal(await projectDb.query('SELECT version FROM schema_migrations WHERE version = ?').get(probeVersion), null);
	assert.equal(await projectDb.query('SELECT table_name FROM information_schema.tables WHERE table_schema = ? AND table_name = ?').get(projectDb.schema, 'migration_rollback_probe'), null);
	assert.equal(await projectDb.query("SELECT value FROM settings WHERE key = 'task-insertion-ordinal'").get().then(row => row.value), String(afterOrdinal.insertion_ordinal));
	await applyPostgresMigrations(projectDb, [...probeBase, async migrationDb => {
		await migrationDb.exec('CREATE TABLE migration_success_probe (id bigint PRIMARY KEY)');
		await migrationDb.run('INSERT INTO migration_success_probe (id) VALUES (?)', [77]);
	}]);
	assert.deepEqual(Array.from(await projectDb.query('SELECT id FROM migration_success_probe').all()), [{ id: 77 }]);
	assert.deepEqual(await projectDb.query('SELECT version FROM schema_migrations WHERE version = ?').get(probeVersion), { version: probeVersion });
	assert.equal((await store.getTask(first.id)).prompt, first.prompt);
	await applyPostgresMigrations(projectDb, Array.from({ length: projectMigrationCount }, (_, index) => async () => { throw new Error('step ' + (index + 1) + ' repeated'); }));
    const globalDb = await getPostgresDatabase('ottr_global');
    try {
      const collisionName = 'registry collision';
      const collisionSchema = projectSchemaName(collisionName);
      await globalDb.run('INSERT INTO project_registry (project_name, schema_name) VALUES (?, ?)', ['different exact project', collisionSchema]);
      await assert.rejects(ProjectStore.open(join(root, collisionName)), /registry conflict/);
      assert.equal(await globalDb.query('SELECT nspname FROM pg_catalog.pg_namespace WHERE nspname = ?').get(collisionSchema), null);
      const unregisteredName = 'unregistered schema';
      const unregisteredSchema = projectSchemaName(unregisteredName);
      await globalDb.exec('CREATE SCHEMA "' + unregisteredSchema + '"');
      await assert.rejects(ProjectStore.open(join(root, unregisteredName)), /no registry identity/);
      assert.equal(await globalDb.query('SELECT project_name FROM project_registry WHERE project_name = ?').get(unregisteredName), null);
    } finally { await globalDb.close(); }
  }
  const importedDb = store.db;
  await store.transaction(async () => {
    await importedDb.run("INSERT INTO turns (id, task_id, kind, prompt, started_at) VALUES (8001, ?, 'work', 'imported turn', 4294967296123)", [first.id]);
    await importedDb.run("INSERT INTO events (id, at, task_id, kind) VALUES (9001, 4294967296123, ?, 'create')", [first.id]);
    await importedDb.run("INSERT INTO pr_review_runs (id, number, started_at, head) VALUES (7001, 33, 4294967296123, 'imported')");
    await importedDb.run("INSERT INTO review_findings (id, card_id, prompt, created_at) VALUES (6001, ?, 'imported finding', 4294967296123)", [first.id]);
  });
  if (backend === 'postgres') await reseedPostgresIdentities(importedDb);
  assert.ok((await store.startTurn(first.id, 'work', 'after import', null)).id > 8001);
  assert.ok((await store.startPrRun(33, 'new head', 4294967296126)) > 7001);
  await store.createTask('event after imported ID');
  assert.ok((await importedDb.query('SELECT id FROM events ORDER BY id DESC LIMIT 1').get()).id > 9001);
  const findingInsert = await store.transaction(() => importedDb.run(
    "INSERT INTO review_findings (card_id, prompt, created_at) VALUES (?, 'after imported finding', 4294967296124)", [first.id],
  ));
  assert.equal(findingInsert.changes, 1);
  assert.ok(BigInt(findingInsert.lastInsertRowid) > 6001n);
  assert.equal((await importedDb.query("SELECT id FROM review_findings WHERE prompt = 'after imported finding'").get()).id, findingInsert.lastInsertRowid);
  console.log(JSON.stringify({ schemaRows, indexRows, globalSchemaRows, legacySchemas, tasks: (await store.listTasks()).length }));
} finally {
  await store.close();
  await global.close();
  if (backend === 'postgres') await closePostgresBackend();
}
`;

interface SchemaRow {
	table_name: string;
	column_name: string;
	data_type: string;
	is_nullable: string;
	column_default: string | null;
}
interface ScenarioResult {
	schemaRows: SchemaRow[];
	indexRows: { name: string; sql: string }[];
	globalSchemaRows: { table_name: string; column_name: string }[];
	legacySchemas: {
		prefix: number;
		schemaRows: SchemaRow[];
		indexRows: { name: string; sql: string }[];
	}[];
	tasks: number;
}

async function runScenarios(
	backend: "sqlite" | "postgres",
	fixture?: PostgresFixture,
): Promise<ScenarioResult> {
	const dir = join(root, backend);
	const env = fixture?.subprocessEnv() ?? {
		...process.env,
		OTTR_DATABASE_URL: "",
	};
	env.OTTR_DATA_DIR = "";
	env.OTTR_SERVER_DATA_DIR = "";
	const child = spawnStoreChild({
		script: `${imports}\nconst root = ${JSON.stringify(dir)}; const backend = ${JSON.stringify(backend)};\n${scenarios}`,
		cwd: import.meta.dir,
		env,
		stdio: ["ignore", "pipe", "pipe"],
	});
	let stdout = "";
	try {
		const [text, stderr, exit] = await Promise.all([
			new Response(child.child.stdout as ReadableStream<Uint8Array>).text(),
			new Response(child.child.stderr as ReadableStream<Uint8Array>).text(),
			child.exited,
		]);
		stdout = text;
		expect({ exit, stderr }).toEqual({ exit: 0, stderr: "" });
	} finally {
		child.killGroup(); // best-effort: a mutant hang must not orphan the child
		try {
			await child.exited;
			await child.supervisorExited;
		} catch {}
	}
	const reopened = spawnStoreChild({
		script: `${imports}
		const backend = ${JSON.stringify(backend)};
		const root = ${JSON.stringify(dir)};
		const global = await GlobalStore.open(root);
		const store = await ProjectStore.open(join(root, 'Mixed CASE λ project'));
		try {
			assert.equal(await store.getTaskReport('z-first'), 'committed');
			assert.equal((await store.getTask('z-first')).prompt, "O'Brien λ\\nprompt");
			assert.ok((await store.listTurns('z-first')).length >= 2);
			assert.equal((await store.listTasks())[0].id, 'b-tie-third');
			assert.equal(await global.get('counter'), 8);
			await store.createTask('new process after reopen');
		} finally {
			await store.close();
			await assert.rejects(store.getTaskReport('z-first'), /closed/);
			await global.close();
			if (backend === 'postgres') await closePostgresBackend();
		}`,
		cwd: import.meta.dir,
		env,
		stdio: ["ignore", "pipe", "pipe"],
	});
	try {
		const [reopenOutput, reopenError, reopenExit] = await Promise.all([
			new Response(reopened.child.stdout as ReadableStream<Uint8Array>).text(),
			new Response(reopened.child.stderr as ReadableStream<Uint8Array>).text(),
			reopened.exited,
		]);
		expect({
			exit: reopenExit,
			stdout: reopenOutput,
			stderr: reopenError,
		}).toEqual({
			exit: 0,
			stdout: "",
			stderr: "",
		});
	} finally {
		reopened.killGroup(); // best-effort: a mutant hang must not orphan the child
		try {
			await reopened.exited;
			await reopened.supervisorExited;
		} catch {}
	}
	return JSON.parse(stdout) as ScenarioResult;
}

function schemaMap(
	rows: readonly { table_name: string; column_name: string }[],
): ApplicationSchema {
	const result = new Map<string, string[]>();
	for (const row of rows) {
		const columns = result.get(row.table_name) ?? [];
		columns.push(row.column_name);
		result.set(row.table_name, columns);
	}
	return result;
}

/** Sorted lowercase column list from the trailing paren group of one index
 *  definition (SQLite sqlite_master.sql or PostgreSQL pg_indexes.indexdef). */
function indexColumns(definition: string): string[] {
	const open = definition.lastIndexOf("(");
	const close = definition.lastIndexOf(")");
	if (open === -1 || close < open)
		throw new Error(`Unparsed index definition: ${definition}`);
	return definition
		.slice(open + 1, close)
		.split(",")
		.map((column) => column.trim().toLowerCase())
		.sort();
}

function normalizedDefault(value: string | null): string | null {
	return (
		value
			?.replace(/::(?:text|bigint|double precision)\b/g, "")
			.replace(/^\((.*)\)$/, "$1") ?? null
	);
}

let sqliteResult: Promise<ScenarioResult> | undefined;
function sqliteScenarios(): Promise<ScenarioResult> {
	sqliteResult ??= runScenarios("sqlite");
	return sqliteResult;
}

const config = readPostgresTestConfig();
describe("shared real-driver store behavior", () => {
	test("SQLite preserves the shared behavior", async () => {
		const result = await sqliteScenarios();
		expect(result.tasks).toBeGreaterThan(2);
	}, 30_000);

	(config ? test : test.skip)(
		"PostgreSQL carries a live pre-1552 holder through the rebuild migration",
		async () => {
			// OTTR-1552 send-back 3: the SQLite rebuild test proves the statement
			// sequence; only a LIVE PostgreSQL database with a holder row proves
			// the row survives the numbered steps on this engine.
			if (config === null)
				throw new Error("PostgreSQL fixture configuration is absent");
			const fixture = await createPostgresFixture(config);
			try {
				// The steps only call db.exec, and the runner's bookkeeping is a
				// version table plus one transaction per step; replicate that here
				// because the fixture's raw connection cannot build the driver's
				// PostgresDatabase (its private backend). applyPostgresMigrations's
				// own runner semantics stay covered by the probe test.
				const execOnly = { exec: (sql: string) => fixture.sql.unsafe(sql) };
				const runStep = async (index: number): Promise<void> => {
					await fixture.sql.unsafe("BEGIN");
					try {
						await globalMigrations[index]!(
							execOnly as unknown as PostgresDatabase,
						);
						await fixture.sql.unsafe(
							"INSERT INTO schema_migrations (version) VALUES ($1)",
							[String(index + 1)],
						);
						await fixture.sql.unsafe("COMMIT");
					} catch (err) {
						await fixture.sql.unsafe("ROLLBACK");
						throw err;
					}
				};
				await fixture.sql.unsafe(
					"CREATE TABLE IF NOT EXISTS schema_migrations (version bigint PRIMARY KEY)",
				);
				// Steps 0 and 1 are the pre-1552 global shape: the single-row
				// gate_slots with nullable holder columns. The per-holder rebuild
				// is the last global step.
				await runStep(0);
				await runStep(1);
				await fixture.sql.unsafe(
					"INSERT INTO gate_slots (id, holder_project, holder_task, holder_turn, holder_class, acquired_at, updated_at) VALUES ('host', 'p1', 'card-7', 42, 'mutation', 1000, 1000)",
				);
				await runStep(2);
				const rows = await fixture.sql.unsafe<
					{
						holder_project: string;
						holder_task: string;
						holder_turn: string;
						holder_class: string;
						acquired_at: string;
					}[]
				>(
					"SELECT holder_project, holder_task, holder_turn, holder_class, acquired_at FROM gate_slots",
				);
				expect(rows).toHaveLength(1);
				expect(rows[0]).toEqual({
					holder_project: "p1",
					holder_task: "card-7",
					holder_turn: "42",
					holder_class: "mutation",
					acquired_at: "1000",
				});
			} finally {
				await fixture.close();
			}
		},
		60_000,
	);

	(config ? test : test.skip)(
		"PostgreSQL preserves behavior and the fully opened SQLite schema",
		async () => {
			if (config === null)
				throw new Error("PostgreSQL fixture configuration is absent");
			const fixture = await createPostgresFixture(config);
			try {
				const [sqlite, postgres] = await Promise.all([
					sqliteScenarios(),
					runScenarios("postgres", fixture),
				]);
				const expected = schemaMap(sqlite.schemaRows);
				// OTTR-1387: the global schema rides the same name parity — kv, the
				// two gate slot tables and OTTR-1681's api_keys on both engines (the comparator
				// excludes the PostgreSQL-only registry and version tables).
				const expectedGlobal = schemaMap(sqlite.globalSchemaRows);
				const actualGlobal = schemaMap(postgres.globalSchemaRows);
				expect(
					applicationSchemaDifferences(expectedGlobal, actualGlobal),
				).toEqual([]);
				expect([...expectedGlobal.keys()].sort()).toEqual([
					"api_keys",
					"gate_slot_queue",
					"gate_slots",
					"kv",
				]);
				// OTTR-1681 (docs/specs/api-keys.md): the loop below compares these columns too.
				expect(expected.get("turns")).toContain("agent_ask");
				expect(expected.get("tasks")).toContain("key_limited");
				expect(expected.get("tasks")).toContain("fresh_session");
				expect(postgres.legacySchemas.map(({ prefix }) => prefix)).toEqual([
					1, 2, 3,
				]);
				for (const legacy of postgres.legacySchemas) {
					expect(
						applicationSchemaDifferences(
							schemaMap(postgres.schemaRows),
							schemaMap(legacy.schemaRows),
						),
						`Upgrade from migration ${legacy.prefix}`,
					).toEqual([]);
					expect(legacy.schemaRows).toEqual(postgres.schemaRows);
				}
				for (const schemaRows of [
					postgres.schemaRows,
					...postgres.legacySchemas.map((legacy) => legacy.schemaRows),
				]) {
					expect(
						applicationSchemaDifferences(expected, schemaMap(schemaRows)),
					).toEqual([]);
					for (const column of sqlite.schemaRows) {
						if (
							column.table_name === "learnings" ||
							column.table_name === "sqlite_sequence"
						)
							continue;
						const target = schemaRows.find(
							(row) =>
								row.table_name === column.table_name &&
								row.column_name === column.column_name,
						);
						expect(
							target,
							`${column.table_name}.${column.column_name}`,
						).toBeDefined();
						const mappedType: Record<string, string> = {
							INTEGER: "bigint",
							REAL: "double precision",
							TEXT: "text",
						};
						const expectedType = mappedType[column.data_type];
						if (expectedType === undefined)
							throw new Error(
								`Unexpected SQLite oracle type: ${column.data_type}`,
							);
						expect(target!.data_type).toBe(expectedType);
						expect(target!.is_nullable).toBe(column.is_nullable);
						expect(normalizedDefault(target!.column_default)).toBe(
							normalizedDefault(column.column_default),
						);
					}
				}
				// OTTR-1331: index definitions participate in the parity too; the
				// card_filed index once landed on (task_id) on fresh PostgreSQL
				// installs while SQLite carried (card_filed_at).
				const sqliteIndexes = new Map(
					sqlite.indexRows.map((row): [string, string[]] => [
						row.name,
						indexColumns(row.sql),
					]),
				);
				expect([...sqliteIndexes.keys()].sort()).toEqual([
					"idx_code_scan_alert_card_filed",
					"idx_code_scan_alert_task",
				]);
				for (const indexRows of [
					postgres.indexRows,
					...postgres.legacySchemas.map((legacy) => legacy.indexRows),
				]) {
					const postgresIndexes = new Map(
						indexRows.map((row): [string, string[]] => [
							row.name,
							indexColumns(row.sql),
						]),
					);
					expect(postgresIndexes).toEqual(sqliteIndexes);
					expect(postgresIndexes.get("idx_code_scan_alert_card_filed")).toEqual(
						["card_filed_at"],
					);
					expect(postgresIndexes.get("idx_code_scan_alert_task")).toEqual([
						"task_id",
					]);
				}
				const schema = projectSchemaName("Mixed CASE λ project");
				const catalogQuery =
					"SELECT table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema = $1 ORDER BY table_name, ordinal_position";
				const beforeDrop = schemaMap(
					await fixture.sql.unsafe<SchemaRow[]>(catalogQuery, [schema]),
				);
				await fixture.sql.unsafe("BEGIN");
				try {
					// The fixture has one connection. The rollback restores these real schema changes.
					await fixture.sql.unsafe(`DROP TABLE "${schema}"."ask_drafts"`);
					await fixture.sql.unsafe(
						`DROP TRIGGER tasks_insertion_ordinal_insert ON "${schema}"."tasks"`,
					);
					await fixture.sql.unsafe(
						`ALTER TABLE "${schema}"."tasks" DROP COLUMN insertion_ordinal`,
					);
					const afterDrop = schemaMap(
						await fixture.sql.unsafe<SchemaRow[]>(catalogQuery, [schema]),
					);
					expect(applicationSchemaDifferences(beforeDrop, afterDrop)).toEqual([
						"ask_drafts: missing table",
						"tasks.insertion_ordinal: missing column",
					]);
				} finally {
					await fixture.sql.unsafe("ROLLBACK");
				}
				expect(
					applicationSchemaDifferences(
						beforeDrop,
						schemaMap(
							await fixture.sql.unsafe<SchemaRow[]>(catalogQuery, [schema]),
						),
					),
				).toEqual([]);
			} finally {
				await fixture.close();
			}
		},
		60_000,
	);
});

describe("application schema comparison", () => {
	test("only named metadata and retired tables are exceptions", () => {
		const expected = new Map([
			["tasks", ["id", "insertion_ordinal"]],
			["schema_future_feature", ["value"]],
			["project_registry_events", ["at"]],
			["learnings", ["text"]],
			["sqlite_sequence", ["name", "seq"]],
		]);
		const actual = new Map([
			["tasks", ["id", "insertion_ordinal"]],
			["schema_migrations", ["version"]],
			["project_registry", ["project_name", "schema_name"]],
		]);
		expect(applicationSchemaDifferences(expected, actual)).toEqual([
			"project_registry_events: missing table",
			"schema_future_feature: missing table",
		]);
		expect(
			applicationSchemaDifferences(
				new Map([["tasks", ["id"]]]),
				new Map([
					["tasks", ["id", "extra"]],
					["new_table", ["id"]],
				]),
			),
		).toEqual([
			"new_table: unexpected table",
			"tasks.extra: unexpected column",
		]);
	});
});

describe("project schema identities", () => {
	test("Unicode, case, long names, and equal stems retain exact identities", async () => {
		const names = [
			"Project",
			"project",
			"λ",
			"🚀",
			"a-b",
			"a b",
			"a".repeat(300),
			`${"a".repeat(300)}b`,
		];
		expect(new Set(names.map(projectSchemaName)).size).toBe(names.length);
		await fc.assert(
			fc.property(
				fc.array(
					fc
						.integer({ min: 1, max: 0x10ffff })
						.filter((code) => code < 0xd800 || code > 0xdfff),
					{ maxLength: 160 },
				),
				(codes) => {
					const name = String.fromCodePoint(...codes);
					const actual = projectSchemaName(name);
					const stem = [...name.toLowerCase()]
						.map((character) =>
							/^[a-z0-9_]$/.test(character) ? character : "_",
						)
						.join("")
						.slice(0, 48);
					const digest = createHash("sha256")
						.update(name)
						.digest("hex")
						.slice(0, 12);
					expect(actual).toBe(`p_${stem}_${digest}`);
					expect(actual).toMatch(/^p_[a-z0-9_]{0,48}_[a-f0-9]{12}$/);
					expect(Buffer.byteLength(actual)).toBeLessThanOrEqual(63);
					expect(projectSchemaName(`${name}A`)).not.toBe(
						projectSchemaName(`${name}a`),
					);
				},
			),
		);
	});
});

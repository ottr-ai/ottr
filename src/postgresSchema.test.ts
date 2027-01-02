// Guard for AGENTS.md hard stop 2's second half: a schema change that converges on
// SQLite must also land on the PostgreSQL migration surface, and the numbered steps
// must actually execute. The PG parity test (src/postgresStore.test.ts) needs a real
// server and skips without a fixture, so a SQLite-only column once passed every local
// gate; this file reads a fully opened SQLite store and runs the real
// applyPostgresMigrations over a recording database stub, in any container.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PostgresDatabase } from "./postgresDriver.ts";
import {
	type ApplicationSchema,
	applicationSchemaDifferences,
	applyPostgresMigrations,
	CONVERGE_LEAD_WAIT_SQL,
	globalMigrations,
	projectMigrationCount,
	projectMigrations,
	projectStepFour,
	projectStepOne,
	projectStepTwo,
} from "./postgresSchema.ts";
import { SCHEMA } from "./store.ts";
import { leadOutcomeCases } from "./test/leadOutcomeCases.ts";
import fc from "./test/properties.ts";
import { type StoreChildHandle, spawnStoreChild } from "./test/storeChild.ts";

/** Column names of one CREATE TABLE body, in order: the first token of each
 *  depth-0 comma group, constraint groups dropped. */
function columnsOfDdl(ddl: string): string[] {
	const body = ddl.slice(ddl.indexOf("(") + 1, ddl.lastIndexOf(")"));
	const groups: string[] = [];
	let depth = 0;
	let current = "";
	for (const ch of body) {
		if (ch === "(") depth += 1;
		if (ch === ")") depth -= 1;
		if (ch === "," && depth === 0) {
			groups.push(current);
			current = "";
			continue;
		}
		current += ch;
	}
	groups.push(current);
	return groups
		.map((group) => group.trim().match(/^\w+/)?.[0]?.toLowerCase() ?? "")
		.filter(
			(name) =>
				name !== "" &&
				!["primary", "check", "foreign", "unique", "constraint"].includes(name),
		);
}

/** Read the actual executed table statements, including later additive steps.
 * Unsupported table changes must fail rather than leave a stale schema snapshot. */
function migratedSchema(statements: readonly string[]): Map<string, string[]> {
	const schema = new Map<string, string[]>();
	for (const statement of statements) {
		const create = statement.match(
			/^CREATE TABLE (?:IF NOT EXISTS )?([a-z_][a-z_0-9]*)\s*\(([\s\S]*)\)\s*$/i,
		);
		if (create !== null) {
			const table = create[1]!.toLowerCase();
			if (schema.has(table))
				throw new Error(`Duplicate CREATE TABLE: ${table}`);
			schema.set(table, columnsOfDdl(statement));
			continue;
		}
		const add = statement.match(
			/^ALTER TABLE ([a-z_][a-z_0-9]*) ADD COLUMN ([a-z_][a-z_0-9]*)\s+[\s\S]+$/i,
		);
		if (add !== null) {
			const table = add[1]!.toLowerCase();
			const columns = schema.get(table);
			if (columns === undefined)
				throw new Error(`ALTER before CREATE: ${table}`);
			const column = add[2]!.toLowerCase();
			if (columns.includes(column))
				throw new Error(`Duplicate column: ${table}.${column}`);
			columns.push(column);
			continue;
		}
		if (
			/^\s*(?:CREATE\s+(?:(?:TEMP|TEMPORARY|UNLOGGED)\s+)?TABLE|ALTER\s+TABLE|DROP\s+TABLE)\b/i.test(
				statement,
			)
		)
			throw new Error(`Unsupported table statement: ${statement}`);
	}
	return schema;
}

/** A child selects SQLite independently of the parent process's cached backend. */
async function openedSqliteSchema(): Promise<ApplicationSchema> {
	const root = mkdtempSync(join(tmpdir(), "postgres-schema-oracle-"));
	let child: StoreChildHandle | undefined;
	try {
		child = spawnStoreChild({
			script: `
				import { ProjectStore } from ${JSON.stringify(new URL("./store.ts", import.meta.url).href)};
				const store = await ProjectStore.open(${JSON.stringify(root)});
				try {
					const schema = [];
					const tables = await store.db.query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all();
					for (const { name } of tables) {
						const columns = await store.db.query("SELECT name FROM pragma_table_info(?) ORDER BY cid").all(name);
						schema.push([name, columns.map(column => column.name)]);
					}
					console.log(JSON.stringify(schema));
				} finally {
					await store.close();
				}
			`,
			env: {
				OTTR_DATABASE_URL: "",
				OTTR_DATA_DIR: "",
				OTTR_SERVER_DATA_DIR: "",
			},
			stdio: ["ignore", "pipe", "pipe"],
		});
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(child.child.stdout as ReadableStream<Uint8Array>).text(),
			new Response(child.child.stderr as ReadableStream<Uint8Array>).text(),
			child.exited,
		]);
		expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
		return new Map(JSON.parse(stdout) as [string, string[]][]);
	} finally {
		if (child !== undefined) {
			child.killGroup();
			await Promise.all([child.exited, child.supervisorExited]);
		}
		rmSync(root, { recursive: true, force: true });
	}
}

/** Index definitions of code_scan_alert in a DDL corpus: index name → sorted
 *  column list, parsed from every CREATE [UNIQUE] INDEX statement. */
function codeScanAlertIndexes(
	corpus: readonly string[],
): Map<string, string[]> {
	const indexes = new Map<string, string[]>();
	for (const match of corpus
		.join("\n")
		.matchAll(
			/CREATE (?:UNIQUE )?INDEX (?:IF NOT EXISTS )?(\w+) ON code_scan_alert \(([^)]+)\)/g,
		))
		indexes.set(
			match[1]!,
			match[2]!
				.split(",")
				.map((column) => column.trim().toLowerCase())
				.sort(),
		);
	return indexes;
}

/** A recording database: applyPostgresMigrations runs its real control flow against
 *  this stub, so the test exercises the migration path, not only the DDL data. */
class MigrationProbeDb {
	readonly schema = "p_probe_000000000000";
	readonly executed: string[] = [];
	readonly runArgs: unknown[][] = [];
	readonly queried: string[] = [];
	readonly applied = new Set<number>();

	/** The stub's indexdef state for the card_filed index, null when absent.
	 *  The default plays the OTTR-1331 wrong-shape state (the card_filed index
	 *  created on (task_id)) as an already-migrated database carries it. exec
	 *  tracks the repair statements, so a test can read the definition the
	 *  migration run leaves behind. */
	cardFiledIndexdef: string | null;

	constructor(
		cardFiledIndexdef:
			| string
			| null = 'CREATE INDEX idx_code_scan_alert_card_filed ON "p_probe_000000000000".code_scan_alert USING btree (task_id)',
	) {
		this.cardFiledIndexdef = cardFiledIndexdef;
	}
	/** Row sets the step SELECTs read back, matched by statement substring:
	 * the migration loop's queries are the OTTR-1252 findings SELECT and the
	 * legacy-lead SELECT, so seeds serve the whole run. */
	querySeeds: { match: string; rows: unknown[] }[] = [];

	exec(statement: string): void {
		this.executed.push(statement);
		// Track the one index the repair step owns so a test can read the
		// definition the migration run leaves behind.
		if (
			statement ===
			`DROP INDEX "${this.schema}"."idx_code_scan_alert_card_filed"`
		)
			this.cardFiledIndexdef = null;
		if (
			statement ===
				"CREATE INDEX idx_code_scan_alert_card_filed ON code_scan_alert (card_filed_at)" ||
			statement ===
				"CREATE INDEX idx_code_scan_alert_card_filed ON code_scan_alert (task_id)"
		)
			this.cardFiledIndexdef = statement;
	}

	run(statement: string, args?: unknown[]): void {
		this.executed.push(statement);
		this.runArgs.push([statement, args]);
		if (
			statement.startsWith("INSERT INTO schema_migrations") &&
			typeof args?.[0] === "number"
		)
			this.applied.add(args[0]);
	}

	query(statement: string): {
		get: (...params: unknown[]) => Promise<unknown>;
		all: () => Promise<unknown[]>;
	} {
		this.queried.push(statement);
		return {
			get: async (...params: unknown[]) => {
				// The pg_indexes probe reads the stub's tracked index state: the
				// stub cannot run pg_catalog, so the repair step's reader decision
				// runs against this staged state.
				if (statement.includes("pg_catalog.pg_indexes"))
					return this.cardFiledIndexdef === null
						? null
						: { indexdef: this.cardFiledIndexdef };
				const version = params[0];
				return typeof version === "number" && this.applied.has(version)
					? { version }
					: null;
			},
			all: async () =>
				this.querySeeds.find((seed) => statement.includes(seed.match))?.rows ??
				[],
		};
	}

	createQueue(): {
		transaction: (work: () => Promise<void>) => Promise<void>;
	} {
		return { transaction: (work) => work() };
	}

	asDatabase(): PostgresDatabase {
		return this as unknown as PostgresDatabase;
	}
}

describe("PostgreSQL migration surface", () => {
	test("every opened SQLite application table and column converges on the executed PostgreSQL steps", async () => {
		const expected = await openedSqliteSchema();
		const db = new MigrationProbeDb();
		await applyPostgresMigrations(db.asDatabase(), projectMigrations);
		const actual = migratedSchema(db.executed);
		expect(expected.get("tasks")).toContain("source_issue");
		expect(expected.get("tasks")).toContain("videos");
		expect(expected.get("code_scan_alert")).toContain("card_filed_at");
		expect(expected.get("pr_review")).toContain("posted_via");
		expect(expected.get("pr_review")).toContain("fixed_threads");
		expect(applicationSchemaDifferences(expected, actual)).toEqual([]);

		// The SQLite-only tables do not define application parity.
		for (const [table, columns] of expected) {
			if (table === "learnings" || table === "sqlite_sequence") continue;
			const missingTable = new Map(actual);
			missingTable.delete(table);
			expect(applicationSchemaDifferences(expected, missingTable)).toContain(
				`${table}: missing table`,
			);
			for (const column of columns) {
				const missingColumn = new Map(actual);
				missingColumn.set(
					table,
					columns.filter((name) => name !== column),
				);
				expect(applicationSchemaDifferences(expected, missingColumn)).toContain(
					`${table}.${column}: missing column`,
				);
			}
		}
	});

	test("new application names and additive columns cannot escape the parity gate", async () => {
		const identifier = fc.stringMatching(/^[a-z][a-z0-9_]{0,16}$/);
		await fc.assert(
			fc.property(identifier, identifier, (tableSuffix, columnSuffix) => {
				const table = `schema_migrations_${tableSuffix}`;
				const column = `added_${columnSuffix}`;
				const expected = new Map([[table, ["id", column]]]);
				const create = `CREATE TABLE ${table} (id bigint PRIMARY KEY, CHECK (id IN (1,2)))`;
				const initial = migratedSchema([create]);
				expect(applicationSchemaDifferences(expected, initial)).toEqual([
					`${table}.${column}: missing column`,
				]);
				expect(applicationSchemaDifferences(expected, new Map())).toEqual([
					`${table}: missing table`,
				]);
				expect(
					applicationSchemaDifferences(
						expected,
						migratedSchema([
							create,
							`ALTER TABLE ${table} ADD COLUMN ${column} text`,
						]),
					),
				).toEqual([]);
			}),
		);
	});

	test("table constraints without a separating space do not become columns", () => {
		expect(
			migratedSchema([
				"CREATE TABLE findings (card_id text, prompt text, UNIQUE(card_id,prompt))",
			]),
		).toEqual(new Map([["findings", ["card_id", "prompt"]]]));
	});

	test("unsupported table changes and invalid statement order fail visibly", () => {
		for (const statement of [
			"ALTER TABLE tasks DROP COLUMN title",
			"ALTER TABLE tasks RENAME TO renamed",
			"CREATE TABLE copied AS SELECT * FROM tasks",
			"DROP TABLE tasks",
		])
			expect(() => migratedSchema([statement])).toThrow(
				"Unsupported table statement",
			);
		expect(() =>
			migratedSchema(["ALTER TABLE absent ADD COLUMN value text"]),
		).toThrow("ALTER before CREATE");
	});

	test("code_scan_alert's SQLite indexes converge on the PostgreSQL steps", () => {
		const expected = codeScanAlertIndexes([SCHEMA]);
		const actual = codeScanAlertIndexes([
			...projectStepOne,
			...projectStepTwo,
			...projectStepFour,
		]);
		// The guarded pair itself: the regression created the card_filed index
		// on (task_id), so fresh installs duplicated the task index and lost
		// the card_filed_at one.
		expect(actual.get("idx_code_scan_alert_card_filed")).toEqual([
			"card_filed_at",
		]);
		expect(actual.get("idx_code_scan_alert_task")).toEqual(["task_id"]);
		expect(actual).toEqual(expected);
	});

	test("the numbered steps execute their statements and record their versions", async () => {
		const db = new MigrationProbeDb();
		await applyPostgresMigrations(db.asDatabase(), projectMigrations);
		// Step 2's ALTER really ran: a step that stops consuming its statement
		// list restores the missing-column bug, and this fails.
		expect(db.executed).toContain(
			"ALTER TABLE pr_review ADD COLUMN posted_via text",
		);
		// Step 4's inline ALTER ran the same way: a step that no longer executes
		// its statement restores the missing-column bug, and this fails.
		expect(db.executed).toContain(
			"ALTER TABLE pr_review ADD COLUMN fixed_threads text",
		);
		// Step 4's statement list really ran, and it carries the deployed index
		// shape: an inline step restored wholesale or a re-broken column pair
		// fails this.
		expect(db.executed).toContain(
			"CREATE INDEX idx_code_scan_alert_task ON code_scan_alert (task_id)",
		);
		expect(db.executed).toContain(
			"CREATE INDEX idx_code_scan_alert_card_filed ON code_scan_alert (card_filed_at)",
		);
		// A fresh install reaches the repair step with step 4's correct shape
		// already in place: the repair must skip, not rebuild.
		expect(
			db.executed.filter((statement) => statement.startsWith("DROP INDEX")),
		).toEqual([]);
		// Step 1's schema ran ahead of step 2's convergence.
		const alter = db.executed.indexOf(
			"ALTER TABLE pr_review ADD COLUMN posted_via text",
		);
		expect(alter).toBeGreaterThan(0);
		expect(
			db.executed
				.slice(0, alter)
				.some((statement) => statement.startsWith("CREATE TABLE pr_review")),
		).toBe(true);
		// The OTTR-1252 step really ran: the ALTER and the waiting-form UPDATE
		// (step 1 keeps the column on fresh databases, this step converges old
		// schemas; a step that stops consuming its statements fails here).
		expect(db.executed).toContain(
			"ALTER TABLE tasks ADD COLUMN waits_validation bigint NOT NULL DEFAULT 0",
		);
		expect(
			db.executed.filter((statement) => statement === CONVERGE_LEAD_WAIT_SQL),
			"the probe's SELECT returns no rows, so no convergence write may run",
		).toEqual([]);
		// The OTTR-1364 step really ran both additive ALTERs.
		expect(db.executed).toContain(
			"ALTER TABLE tasks ADD COLUMN hold_role text",
		);
		expect(db.executed).toContain(
			"ALTER TABLE turns ADD COLUMN model_reason text",
		);
		// The OTTR-1371 step really ran its additive ALTER.
		expect(db.executed).toContain(
			"ALTER TABLE turns ADD COLUMN usage_reset_at bigint",
		);
		// The OTTR-1368 step really ran: the retro_batch column joins old schemas.
		expect(db.executed).toContain(
			"ALTER TABLE tasks ADD COLUMN retro_batch text",
		);
		// The OTTR-1387 step really ran: the hold_kind column joins old schemas.
		expect(db.executed).toContain(
			"ALTER TABLE tasks ADD COLUMN hold_kind text",
		);
		// The OTTR-1681 step really ran all its ALTERs.
		expect(db.executed).toContain(
			"ALTER TABLE tasks ADD COLUMN fresh_session bigint NOT NULL DEFAULT 0",
		);
		expect(db.executed).toContain(
			"ALTER TABLE turns ADD COLUMN agent_ask text",
		);
		expect(db.executed).toContain(
			"ALTER TABLE tasks ADD COLUMN key_limited bigint NOT NULL DEFAULT 0",
		);
		expect(db.executed).toContain(
			"ALTER TABLE tasks ADD COLUMN videos text NOT NULL DEFAULT '[]'",
		);
		// Every step version carries its record; the count derives from the real
		// step list, so a new store step never desyncs the pin. Numeric sort: the
		// default sort orders 10 before 2.
		expect([...db.applied].sort((a, b) => a - b)).toEqual(
			Array.from({ length: projectMigrationCount }, (_, index) => index + 1),
		);
		// A recorded version skips its step: the re-run only re-ensures the
		// migrations table and executes no step statement.
		db.executed.length = 0;
		await applyPostgresMigrations(db.asDatabase(), projectMigrations);
		expect(
			db.executed.filter((statement) =>
				/ALTER TABLE|CREATE TABLE pr_review|INSERT INTO settings/.test(
					statement,
				),
			),
		).toEqual([]);
	});

	// Version 7 repairs the index. Later migrations have separate checks.
	const repairMigrations = projectMigrations.slice(0, 7);

	test("the repair skips an already-migrated database whose index is correct or absent", async () => {
		const migrated = (indexdef: string | null) => {
			const db = new MigrationProbeDb(indexdef);
			// Versions 1..6 recorded before the repair step existed: every
			// earlier step skips and only the repair's decision runs.
			for (let version = 1; version < repairMigrations.length; version++)
				db.run("INSERT INTO schema_migrations (version) VALUES (?)", [version]);
			return db;
		};
		const correct = migrated(
			'CREATE INDEX idx_code_scan_alert_card_filed ON "p_probe_000000000000".code_scan_alert USING btree (card_filed_at)',
		);
		await applyPostgresMigrations(correct.asDatabase(), repairMigrations);
		expect(
			correct.executed.filter(
				(statement) =>
					statement.startsWith("DROP INDEX") ||
					statement.startsWith("CREATE INDEX"),
			),
		).toEqual([]);
		const absent = migrated(null);
		await applyPostgresMigrations(absent.asDatabase(), repairMigrations);
		expect(
			absent.executed.filter((statement) => statement.startsWith("DROP INDEX")),
		).toEqual([]);
	});

	test("the repair rebuilds an already-migrated database onto the deployed shape", async () => {
		const db = new MigrationProbeDb(
			'CREATE INDEX idx_code_scan_alert_card_filed ON "p_probe_000000000000".code_scan_alert USING btree (task_id)',
		);
		for (let version = 1; version < repairMigrations.length; version++)
			db.run("INSERT INTO schema_migrations (version) VALUES (?)", [version]);
		// The seeding itself is not part of the migration run under test.
		db.executed.length = 0;
		await applyPostgresMigrations(db.asDatabase(), repairMigrations);
		// Exact run: the migrations table, then the drop, then the deployed
		// definition, then the step's version record. A repair that drops
		// without recreating, recreates the wrong columns, or recreates before
		// the drop, fails this.
		expect(db.executed).toEqual([
			"CREATE TABLE IF NOT EXISTS schema_migrations (version bigint PRIMARY KEY)",
			`DROP INDEX "${db.schema}"."idx_code_scan_alert_card_filed"`,
			"CREATE INDEX idx_code_scan_alert_card_filed ON code_scan_alert (card_filed_at)",
			"INSERT INTO schema_migrations (version) VALUES (?)",
		]);
		expect(db.cardFiledIndexdef).toBe(
			"CREATE INDEX idx_code_scan_alert_card_filed ON code_scan_alert (card_filed_at)",
		);
	});

	test("the lead wait step converges undecided legacy rows and leaves decided rows alone (OTTR-1252)", async () => {
		const db = new MigrationProbeDb();
		// The undecided set: never validated, newest outcome still blocked, a
		// deployment result its question card has not settled, and a grilled
		// lead whose wiped details hide a blocked finding — the finding record
		// survives the wipe and rules. The decided set: a confirmed result
		// (segment and finding agree), the operator's applies answer (marker in
		// the prompt), and a validated row with no readable record anywhere
		// (recorded through the started-lead branch, which keeps no findings).
		// A duplicate ALTER on a fresh database is impossible here — the probe
		// has no tables — so the fresh-database ordering is covered by the
		// real-driver suite and the step's outside-projectStepOne placement pin.
		// OTTR-1252: the shared outcome selector's cases (src/test/
		// leadOutcomeCases.ts) drive the step through the same table the settle,
		// the reset and the SQLite convergence use. The seeds carry the query's
		// production fields (finding_order, card_id, created_at, kind,
		// follow_up_of) and are SHUFFLED: the step's own selector sorts the runs
		// newest first and takes the first result per lead, so insertion order
		// must not matter.
		const caseRows: unknown[] = [];
		const caseLeads: { id: string; waits: boolean }[] = [];
		leadOutcomeCases.forEach((outcomeCase, index) => {
			const leadId = `C${index}`;
			caseLeads.push({ id: leadId, waits: outcomeCase.waits });
			for (const run of outcomeCase.runs) {
				const cardId = `${leadId}-run-${run.foreign ? "F" : "R"}-${run.createdAt}`;
				// The conflicting results are inserted REVERSED (the later result
				// first, its finding_order still the larger one): an adapter that
				// ignores finding_order and reads insertion order picks the wrong
				// result for every duplicate case.
				const reversed = [...run.results].reverse();
				reversed.forEach((outcome, reverseIndex) => {
					const order = run.results.length - 1 - reverseIndex;
					caseRows.push({
						prompt: `Validation: #${leadId} ${outcome}${order > 0 ? `\nrepeat ${order}` : ""}`,
						finding_order: (index + 1) * 10 + order,
						card_id: cardId,
						created_at: run.createdAt,
						kind: "validation",
						follow_up_of: run.foreign ? "F" : "R",
					});
				});
			}
		});
		// Shuffle: a fixture that depends on its own insertion order cannot catch
		// a selection-order bug (send-back 6's drift).
		for (let swap = caseRows.length - 1; swap > 0; swap--) {
			const other = (swap * 7) % (swap + 1);
			[caseRows[swap], caseRows[other]] = [caseRows[other]!, caseRows[swap]!];
		}
		// Two static rows beyond the table: the operator's applies answer (marker
		// in the prompt, no findings) and a validated row with no readable record
		// anywhere (recorded through the started-lead branch, which keeps no
		// findings) — both stay decided, because the reset can only act on
		// recorded findings.
		const extras = [
			{
				id: "X1",
				prompt:
					"Needs validation: proxy header\nThe user answered the review's question: Applies",
				validated_at: null,
				follow_up_of: "R",
			},
			{
				id: "X2",
				prompt: "Needs validation: grilled confirmed lead",
				validated_at: 900,
				follow_up_of: "R",
			},
		];
		db.querySeeds = [
			{ match: "FROM review_findings", rows: caseRows },
			{
				match: "FROM tasks",
				rows: [
					...caseLeads.map((lead) => ({
						id: lead.id,
						prompt: `Needs validation: case ${lead.id}`,
						validated_at: 900,
						follow_up_of: "R",
					})),
					...extras,
				],
			},
		];
		await applyPostgresMigrations(db.asDatabase(), projectMigrations);
		// The step reads the findings through the one canonical query, and the
		// selection filters by the lead's own review (the legacy rows carry
		// follow_up_of for the grouping).
		expect(
			db.queried.some((statement) =>
				statement.includes("FROM review_findings"),
			),
		).toBe(true);
		expect(
			db.queried.some((statement) =>
				statement.includes("c.follow_up_of AS follow_up_of"),
			),
		).toBe(true);
		const converged = db.runArgs
			.filter(([statement]) => statement === CONVERGE_LEAD_WAIT_SQL)
			.map(([, args]) => (args as unknown[])[0]);
		const expected = [
			...caseLeads.filter((lead) => lead.waits).map((lead) => lead.id),
		];
		expect(converged.sort()).toEqual(expected.sort());
		expect(converged).not.toContain("X1");
		expect(converged).not.toContain("X2");
	});

	test("the global steps create the gate slot tables and record their versions", async () => {
		const db = new MigrationProbeDb();
		await applyPostgresMigrations(db.asDatabase(), globalMigrations);
		// Step 1 stays the kv + registry pair; step 2 (OTTR-1387) carries the two
		// gate slot tables, so a step that stops consuming its statements fails here.
		expect(db.executed).toContain(
			"CREATE TABLE gate_slots (id text PRIMARY KEY, holder_project text, holder_task text, holder_turn bigint, holder_class text, acquired_at bigint, updated_at bigint NOT NULL)",
		);
		expect(db.executed).toContain(
			"CREATE TABLE gate_slot_queue (slot_id text NOT NULL, project text NOT NULL, task_id text NOT NULL, turn bigint NOT NULL, class text NOT NULL, mode text NOT NULL, requested_at bigint NOT NULL, claimed_at bigint, PRIMARY KEY (slot_id, project, task_id))",
		);
		// Step order: the slot tables come after the registry table exists.
		const slots = db.executed.indexOf(
			"CREATE TABLE gate_slots (id text PRIMARY KEY, holder_project text, holder_task text, holder_turn bigint, holder_class text, acquired_at bigint, updated_at bigint NOT NULL)",
		);
		expect(
			db.executed
				.slice(0, slots)
				.some((statement) =>
					statement.startsWith("CREATE TABLE project_registry"),
				),
		).toBe(true);
		// Step 3 (the multi-holder rebuild) runs after the fresh tables: it
		// carries the pre-rebuild holder rows into the per-holder shape.
		const rebuild = db.executed.indexOf(
			"CREATE TABLE gate_slots_v2 (id text NOT NULL, holder_project text NOT NULL, holder_task text NOT NULL, holder_turn bigint NOT NULL, holder_class text NOT NULL, acquired_at bigint, updated_at bigint NOT NULL, PRIMARY KEY (holder_project, holder_task, holder_turn))",
		);
		expect(rebuild).toBeGreaterThan(slots);
		// The copy carries every holder column by name and sits between the
		// create and the drop: deleting the copy line, or copying a truncated
		// column list, breaks this order. The live-copy behavior itself is
		// proven by the SQLite rebuild test (gateSlot.test.ts "a pre-1552
		// database rebuilds with its holder and queue carried"), which runs the
		// same statement sequence against a real database with a live holder.
		const copy = db.executed.indexOf(
			"INSERT INTO gate_slots_v2 (id, holder_project, holder_task, holder_turn, holder_class, acquired_at, updated_at) SELECT id, holder_project, holder_task, holder_turn, holder_class, acquired_at, updated_at FROM gate_slots WHERE holder_project IS NOT NULL AND holder_task IS NOT NULL AND holder_turn IS NOT NULL AND holder_class IS NOT NULL",
		);
		expect(copy).toBeGreaterThan(rebuild);
		const drop = db.executed.indexOf("DROP TABLE gate_slots");
		expect(drop).toBeGreaterThan(copy);
		const rename = db.executed.indexOf(
			"ALTER TABLE gate_slots_v2 RENAME TO gate_slots",
		);
		expect(rename).toBeGreaterThan(drop);
		// Step 4 (OTTR-1681, docs/specs/api-keys.md) carries the api_keys table:
		// hash-only key storage in the global store, after the slot tables.
		const apiKeys = db.executed.indexOf(
			"CREATE TABLE api_keys (id text PRIMARY KEY, name text NOT NULL, level text NOT NULL CHECK (level IN ('read','write','operate')), projects text NOT NULL, tenant_id text, key_hash text NOT NULL UNIQUE, key_prefix text NOT NULL, created_at bigint NOT NULL, expires_at bigint, last_used_at bigint, revoked_at bigint)",
		);
		expect(apiKeys).toBeGreaterThan(rename);
		// Every step recorded its version; a re-run runs no step statement.
		expect([...db.applied].sort((a, b) => a - b)).toEqual([1, 2, 3, 4]);
		db.executed.length = 0;
		await applyPostgresMigrations(db.asDatabase(), globalMigrations);
		// Only the migrations-table re-ensure runs; no step statement repeats.
		expect(
			db.executed.filter((statement) =>
				/CREATE TABLE (gate_|api_keys)/.test(statement),
			),
		).toEqual([]);
	});
});

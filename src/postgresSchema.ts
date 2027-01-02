import { createHash } from "node:crypto";
import { retitleBareLeadTitles } from "./auditLeads.ts";
import {
	getPostgresDatabase,
	type PostgresDatabase,
} from "./postgresDriver.ts";
import {
	legacyLeadWaits,
	type ValidationOutcomeRow,
	validationOutcomes,
} from "./scheduler.ts";

export function projectSchemaName(name: string): string {
	const stem = name
		.toLowerCase()
		.replace(/[^a-z0-9_]/gu, "_")
		.slice(0, 48);
	const hash = createHash("sha256").update(name).digest("hex").slice(0, 12);
	return `p_${stem}_${hash}`;
}

function quotedSchema(schema: string): string {
	if (
		schema.length > 63 ||
		/[^a-z0-9_]/.test(schema) ||
		(schema !== "ottr_global" &&
			!/^p_[a-z0-9_]{0,48}_[a-f0-9]{12}$/.test(schema))
	)
		throw new Error("Invalid PostgreSQL schema identifier");
	return `"${schema}"`;
}

export type PostgresMigration = (db: PostgresDatabase) => Promise<void>;

/** Each step and its version record share one retry-safe transaction. */
export async function applyPostgresMigrations(
	db: PostgresDatabase,
	steps: readonly PostgresMigration[],
): Promise<void> {
	quotedSchema(db.schema);
	const queue = db.createQueue();
	await queue.transaction(async () => {
		await db.exec(
			"CREATE TABLE IF NOT EXISTS schema_migrations (version bigint PRIMARY KEY)",
		);
	});
	for (let index = 0; index < steps.length; index++) {
		const version = index + 1;
		await queue.transaction(async () => {
			const applied = await db
				.query<{ version: number }, [number]>(
					"SELECT version FROM schema_migrations WHERE version = ?",
				)
				.get(version);
			if (applied !== null) return;
			await steps[index]!(db);
			await db.run("INSERT INTO schema_migrations (version) VALUES (?)", [
				version,
			]);
		});
	}
}

/** Import calls this after explicit IDs, before ordinary generated inserts. */
export async function reseedPostgresIdentities(
	db: PostgresDatabase,
): Promise<void> {
	const schema = quotedSchema(db.schema);
	await db.createQueue().transaction(async () => {
		for (const table of [
			"turns",
			"events",
			"pr_review_runs",
			"review_findings",
		]) {
			const maximum = await db
				.query<{ id: number | bigint | null }, []>(
					`SELECT MAX(id) AS id FROM ${schema}."${table}"`,
				)
				.get();
			const id = maximum?.id == null ? 0n : BigInt(maximum.id);
			await db
				.query(
					"SELECT pg_catalog.setval(pg_catalog.pg_get_serial_sequence(?, 'id'), ?, ?)",
				)
				.get(`${db.schema}.${table}`, id > 0n ? id : 1n, id > 0n);
		}
	});
}

/** The global schema's numbered steps, in order; version = index + 1. Exported
 *  for src/postgresSchema.test.ts, which runs them against a recording stub. */
export const globalMigrations: readonly PostgresMigration[] = [
	async (db) => {
		await db.exec(
			"CREATE TABLE kv (key text PRIMARY KEY, value text NOT NULL)",
		);
		await db.exec(
			"CREATE TABLE project_registry (project_name text PRIMARY KEY, schema_name text NOT NULL UNIQUE)",
		);
	},
	// OTTR-1387 the host gate slot (docs/specs/full-suite-slot.md): one slot row
	// (id 'host') plus its waiters, keyed per project and task. The SQLite global
	// open converges the same two tables additively; the fresh-DDL parity holds
	// because fresh databases run every step. Timestamps are bigint epoch ms.
	async (db) => {
		await db.exec(
			"CREATE TABLE gate_slots (id text PRIMARY KEY, holder_project text, holder_task text, holder_turn bigint, holder_class text, acquired_at bigint, updated_at bigint NOT NULL)",
		);
		await db.exec(
			"CREATE TABLE gate_slot_queue (slot_id text NOT NULL, project text NOT NULL, task_id text NOT NULL, turn bigint NOT NULL, class text NOT NULL, mode text NOT NULL, requested_at bigint NOT NULL, claimed_at bigint, PRIMARY KEY (slot_id, project, task_id))",
		);
	},
	// OTTR-1552 the gate slot holds one row PER holder (docs/specs/full-suite-slot.md
	// "Second suite slot setting"): the pre-1552 table keyed its one row by id. The
	// column set does not change, so the SQLite/PostgreSQL parity stays equal, and
	// the family id column stays for the queue rows. The migration runner wraps
	// every step (and its schema-version record) in one transaction, so a failed
	// rebuild commits neither side.
	async (db) => {
		await db.exec(
			"CREATE TABLE gate_slots_v2 (id text NOT NULL, holder_project text NOT NULL, holder_task text NOT NULL, holder_turn bigint NOT NULL, holder_class text NOT NULL, acquired_at bigint, updated_at bigint NOT NULL, PRIMARY KEY (holder_project, holder_task, holder_turn))",
		);
		await db.exec(
			"INSERT INTO gate_slots_v2 (id, holder_project, holder_task, holder_turn, holder_class, acquired_at, updated_at) SELECT id, holder_project, holder_task, holder_turn, holder_class, acquired_at, updated_at FROM gate_slots WHERE holder_project IS NOT NULL AND holder_task IS NOT NULL AND holder_turn IS NOT NULL AND holder_class IS NOT NULL",
		);
		await db.exec("DROP TABLE gate_slots");
		await db.exec("ALTER TABLE gate_slots_v2 RENAME TO gate_slots");
	},
	// OTTR-1681 limited API keys (docs/specs/api-keys.md "Storage and migrations"):
	// the keys live in the global store, one row per key, key_hash unique. The
	// SQLite global open converges the same table through its missing-table
	// existence check (the gate-slot pattern); fresh databases run this step.
	// Storage keeps the sha256 hash only, never the raw key. tenant_id stays null
	// on self-hosted; the column exists so hosted mode can enable keys later
	// without a migration. Timestamps are bigint epoch ms.
	async (db) => {
		await db.exec(
			"CREATE TABLE api_keys (id text PRIMARY KEY, name text NOT NULL, level text NOT NULL CHECK (level IN ('read','write','operate')), projects text NOT NULL, tenant_id text, key_hash text NOT NULL UNIQUE, key_prefix text NOT NULL, created_at bigint NOT NULL, expires_at bigint, last_used_at bigint, revoked_at bigint)",
		);
	},
];

export async function initializeGlobalSchema(
	db: PostgresDatabase,
): Promise<void> {
	if (db.schema !== "ottr_global")
		throw new Error("Invalid global PostgreSQL schema");
	await db.createQueue().transaction(async () => {
		await db.exec('CREATE SCHEMA IF NOT EXISTS "ottr_global"');
	});
	await applyPostgresMigrations(db, globalMigrations);
}

export async function initializeProjectSchema(
	db: PostgresDatabase,
	exactProjectName: string,
): Promise<void> {
	const schema = projectSchemaName(exactProjectName);
	if (schema !== db.schema)
		throw new Error("PostgreSQL project schema identity mismatch");
	const identifier = quotedSchema(schema);
	const global = await getPostgresDatabase("ottr_global");
	try {
		await initializeGlobalSchema(global);
		await db.createQueue().transaction(async () => {
			const registrations = await global
				.query<{ project_name: string; schema_name: string }, [string, string]>(
					"SELECT project_name, schema_name FROM project_registry WHERE project_name = ? OR schema_name = ?",
				)
				.all(exactProjectName, schema);
			if (
				registrations.some(
					(row) =>
						row.project_name !== exactProjectName || row.schema_name !== schema,
				)
			)
				throw new Error("PostgreSQL project registry conflict");
			const existing = await db
				.query<{ nspname: string }, [string]>(
					"SELECT nspname FROM pg_catalog.pg_namespace WHERE nspname = ?",
				)
				.get(schema);
			if (registrations.length === 0) {
				if (existing !== null)
					throw new Error("PostgreSQL project schema has no registry identity");
				await global.run(
					"INSERT INTO project_registry (project_name, schema_name) VALUES (?, ?)",
					[exactProjectName, schema],
				);
				await db.exec(`CREATE SCHEMA ${identifier}`);
			} else if (existing === null) {
				throw new Error("PostgreSQL registered project schema is absent");
			}
		});
	} finally {
		await global.close();
	}
	await applyPostgresMigrations(db, projectMigrations);
}

export type ApplicationSchema = ReadonlyMap<string, readonly string[]>;
const comparisonExceptions: Record<string, true> = {
	learnings: true,
	sqlite_sequence: true,
	project_registry: true,
	schema_migrations: true,
};

/** Compare exact application names, never prefixes that can hide new tables. */
export function applicationSchemaDifferences(
	expected: ApplicationSchema,
	actual: ApplicationSchema,
): string[] {
	const differences: string[] = [];
	const tables = new Set([...expected.keys(), ...actual.keys()]);
	for (const table of [...tables].sort()) {
		if (Object.hasOwn(comparisonExceptions, table)) continue;
		const wanted = expected.get(table);
		const found = actual.get(table);
		if (wanted === undefined || found === undefined) {
			differences.push(
				`${table}: ${wanted === undefined ? "unexpected" : "missing"} table`,
			);
			continue;
		}
		for (const column of new Set([...wanted, ...found])) {
			if (!wanted.includes(column))
				differences.push(`${table}.${column}: unexpected column`);
			if (!found.includes(column))
				differences.push(`${table}.${column}: missing column`);
		}
	}
	return differences;
}

/** The project schema's numbered steps, in order; version = index + 1. Exported for
 *  src/postgresSchema.test.ts, which runs them against a recording stub. */
export const projectMigrations: readonly PostgresMigration[] = [
	async (db) => {
		for (const statement of projectStepOne) await db.exec(statement);
		await db.run(
			"INSERT INTO settings (key, value) VALUES ('task-insertion-ordinal', '0')",
		);
		const schema = quotedSchema(db.schema);
		await db.exec(`CREATE FUNCTION ${schema}.allocate_task_insertion_ordinal() RETURNS trigger
		LANGUAGE plpgsql AS $ordinal$
		DECLARE current_ordinal bigint;
		BEGIN
			SELECT CAST(value AS bigint) INTO STRICT current_ordinal FROM ${schema}.settings
				WHERE key = 'task-insertion-ordinal' FOR UPDATE;
			IF NEW.insertion_ordinal IS NULL THEN
				IF TG_OP = 'UPDATE' THEN RAISE EXCEPTION 'Invalid task insertion ordinal'; END IF;
				NEW.insertion_ordinal := current_ordinal + 1;
			END IF;
			IF NEW.insertion_ordinal <= 0 THEN RAISE EXCEPTION 'Invalid task insertion ordinal'; END IF;
			IF NEW.insertion_ordinal > current_ordinal THEN
				UPDATE ${schema}.settings SET value = CAST(NEW.insertion_ordinal AS text)
					WHERE key = 'task-insertion-ordinal';
			END IF;
			RETURN NEW;
		END; $ordinal$`);
		await db.exec(`CREATE TRIGGER tasks_insertion_ordinal_insert BEFORE INSERT OR UPDATE OF insertion_ordinal
		ON ${schema}.tasks FOR EACH ROW EXECUTE FUNCTION ${schema}.allocate_task_insertion_ordinal()`);
	},
	// posted_via landed with the board's automatic PR review posts
	// (docs/specs/pr-review-auto-post.md): the same additive convergence the SQLite
	// ProjectStore.addColumn path runs. Step 1 keeps the d4a617f oracle untouched, so a
	// fresh database gets the column from this step too. Null reads as "not posted by
	// this build", the state of every older row.
	async (db) => {
		for (const statement of projectStepTwo) await db.exec(statement);
	},
	// OTTR-1164: retitle open lead cards that still carry the bare "Needs
	// validation" tag as their whole title, from the stored prompt — the same
	// step the SQLite convergence runs in ProjectStore.open. No-op on a fresh
	// database (no rows yet); idempotent afterwards.
	async (db) => {
		await retitleBareLeadTitles(db);
	},
	// Preserve versions 1–3; converge both fresh and existing project schemas with
	// SQLite's outside-issue provenance and code-scanning alert storage. LIMIT 1
	// matches SQLite's scalar lookup when multiple imports reference one card.
	// OTTR-1331: the numbered step carries the deployed index shape —
	// idx_code_scan_alert_task on (task_id) and idx_code_scan_alert_card_filed
	// on (card_filed_at); the repair step at the end of this list rebuilds
	// databases created while the second index was mis-shaped onto (task_id).
	async (db) => {
		for (const statement of projectStepFour) await db.exec(statement);
	},
	// OTTR-1267 agent-data sync gate records (docs/specs/agent-data-sync-gate.md):
	// the same additive convergence the SQLite ProjectStore.addColumn path runs.
	// NOT NULL DEFAULT '[]' so every older row reads as "no gate run yet".
	async (db) => {
		await db.exec(
			"ALTER TABLE tasks ADD COLUMN sync_gate_log text NOT NULL DEFAULT '[]'",
		);
	},
	// fixed_threads landed with the re-review's fixed-finding verdicts
	// (docs/specs/pr-reviews.md "Resolve fixed threads"): the same additive
	// convergence the SQLite ProjectStore.addColumn path runs. Step 1 keeps the
	// d4a617f oracle untouched, so a fresh database gets the column from this step
	// too. Null reads as "no re-review verdicts", the state of every older row.
	async (db) => {
		await db.exec("ALTER TABLE pr_review ADD COLUMN fixed_threads text");
	},
	// OTTR-1331: databases created or upgraded while step 4 mis-shaped
	// idx_code_scan_alert_card_filed onto (task_id) carry the task index twice
	// and lack the card_filed_at index. Rebuild only that wrong shape; deployed
	// databases with the correct definition skip the drop, and fresh installs
	// reach this step with the correct shape already in place.
	async (db) => {
		const wrong = await db
			.query<{ indexdef: string }, [string]>(
				"SELECT indexdef FROM pg_catalog.pg_indexes WHERE schemaname = ? AND indexname = 'idx_code_scan_alert_card_filed'",
			)
			.get(db.schema);
		if (wrong === null || !wrong.indexdef.includes("(task_id)")) return;
		await db.exec(
			`DROP INDEX ${quotedSchema(db.schema)}."idx_code_scan_alert_card_filed"`,
		);
		await db.exec(
			"CREATE INDEX idx_code_scan_alert_card_filed ON code_scan_alert (card_filed_at)",
		);
	},
	// OTTR-1252: the lead wait marker — the same convergence the SQLite open runs
	// (docs/specs/lead-waits-validation.md). The column lives in this step, not in
	// projectStepOne: the steps run on fresh databases too, so a stepOne column
	// plus this step's ALTER would fail with duplicate_column (source_issue and
	// posted_via follow the same outside-stepOne rule). Only undecided leads
	// converge — legacyLeadWaits reads the newest Validated-by segment, which no
	// LIKE can do (newest-wins), so the pass decides per row: a confirmed result,
	// a refuted lead, or the operator's applies answer (marker in the prompt) is
	// decided work that keeps its stage; never-validated, still-blocked and
	// unanswered deployment leads take the waiting form. Idempotent: only
	// stage-backlog rows match, so a converged lead (now todo) never matches
	// again, and queued_at is never restamped. The 'Needs-validation lead
	// questions' prefix does not match (the hyphen), so the question cards stay
	// untouched.
	async (db) => {
		await db.exec(
			"ALTER TABLE tasks ADD COLUMN waits_validation bigint NOT NULL DEFAULT 0",
		);
		// Completed runs supply persistent results after a later details edit.
		// The shared query and selector preserve lifecycle, review, and result order.
		const outcomeRows = await selectAppliedValidationOutcomeRows(db);
		const legacy = await db
			.query<
				{
					id: string;
					prompt: string;
					details: string | null;
					validated_at: number | null;
					follow_up_of: string | null;
				},
				[]
			>(
				"SELECT id, prompt, details, validated_at, follow_up_of FROM tasks WHERE stage = 'backlog' AND cancelled_at IS NULL AND prompt LIKE 'Needs validation%'",
			)
			.all();
		const byReview = new Map<string, typeof legacy>();
		for (const row of legacy) {
			if (row.follow_up_of === null) continue;
			const group = byReview.get(row.follow_up_of);
			if (group === undefined) byReview.set(row.follow_up_of, [row]);
			else group.push(row);
		}
		for (const [reviewId, group] of byReview) {
			const outcomes = validationOutcomes(reviewId, outcomeRows);
			for (const row of group)
				if (
					legacyLeadWaits(
						row.prompt,
						row.validated_at,
						row.details,
						outcomes.get(row.id)?.outcome ?? null,
					)
				)
					await db.run(CONVERGE_LEAD_WAIT_SQL, [row.id]);
		}
	},
	// OTTR-1226: the main checkout's target ref tip a guarded work turn recorded at its
	// start (docs/specs/work-turn-main-guard.md); the settle and the merge claim compare
	// the live ref against it. Null reads as "no recorded base", the state of every older
	// row and of cards without a guarded work turn.
	async (db) => {
		await db.exec("ALTER TABLE tasks ADD COLUMN main_base text");
	},
	// OTTR-1367: the card's production check and the supervisor's watch record
	// (docs/specs/production-check.md), nullable JSON text. Null reads as "no check" and
	// "the watch has not started", the state of every older row.
	async (db) => {
		await db.exec("ALTER TABLE tasks ADD COLUMN production_check text");
		await db.exec("ALTER TABLE tasks ADD COLUMN production_check_state text");
	},
	// OTTR-1368: the weekly batch key and entries of a retro rule batch card
	// (docs/specs/retro-rule-batches.md), as JSON. Null on every other card and on
	// every older row.
	async (db) => {
		await db.exec("ALTER TABLE tasks ADD COLUMN retro_batch text");
	},
	// OTTR-1364 quota-aware dispatch (docs/specs/quota-aware-dispatch.md): the chain key a
	// usage hold was evaluated against, and why a turn ran on a quota fallback. The same
	// additive convergence the SQLite ProjectStore.addColumn path runs; outside
	// projectStepOne for the duplicate_column reason above. Null reads as "no role" and
	// "role or card model", the state of every older row.
	async (db) => {
		await db.exec("ALTER TABLE tasks ADD COLUMN hold_role text");
		await db.exec("ALTER TABLE turns ADD COLUMN model_reason text");
	},
	// OTTR-1371 (docs/specs/quota-aware-dispatch.md, dispatch point 2): the known reset of
	// a usage-limit stop whose immediate fallback the settle queued. Same additive
	// convergence as the SQLite ProjectStore.addColumn path; null for every older row.
	async (db) => {
		await db.exec("ALTER TABLE turns ADD COLUMN usage_reset_at bigint");
	},
	// OTTR-1401 (docs/specs/resume-waits.md): the tracked resume wait a needs_you park
	// carries. Same additive convergence as the SQLite ProjectStore.addColumn path; null
	// for every older row.
	async (db) => {
		await db.exec("ALTER TABLE tasks ADD COLUMN resume_after bigint");
		await db.exec("ALTER TABLE tasks ADD COLUMN resume_when_done text");
	},
	// OTTR-1387 the host gate slot (docs/specs/full-suite-slot.md): which hold kind
	// holds the card. 'gate-slot' = the host gate-slot queue; null = a legacy usage,
	// provider, or VM hold. The same additive convergence the SQLite
	// ProjectStore.addColumn path runs; outside projectStepOne for the
	// duplicate_column reason above. The SQLite fresh DDL carries the column too.
	async (db) => {
		await db.exec("ALTER TABLE tasks ADD COLUMN hold_kind text");
	},
	// OTTR-1408 delta reviews (docs/specs/release-delta-review.md): the queued delta
	// rounds of a release card, and the head the queued or last-run delta covered. The
	// same additive convergence the SQLite ProjectStore.addColumn path runs; outside
	// projectStepOne for the duplicate_column reason above. The default 0 and the null
	// head read as "no delta yet", the state of every older row.
	async (db) => {
		await db.exec(
			"ALTER TABLE tasks ADD COLUMN delta_reviews bigint NOT NULL DEFAULT 0",
		);
		await db.exec("ALTER TABLE tasks ADD COLUMN delta_review_head text");
	},
	// OTTR-1451 the interrupted delta round's retry count (docs/specs/
	// release-delta-review.md "The interrupted round"): one retry per stop, shared by
	// gate-wait resumes and operator replies. Its own step, so live boards that already
	// applied the OTTR-1408 step converge too.
	async (db) => {
		await db.exec(
			"ALTER TABLE tasks ADD COLUMN delta_retries bigint NOT NULL DEFAULT 0",
		);
	},
	// OTTR-1463 the requeued work-check rerun count: the card waits in the queue with a
	// backoff and the dispatch reruns the check itself (no work turn, no steer) up to the
	// retry bound. Same additive convergence as the SQLite ProjectStore.addColumn path;
	// outside projectStepOne for the duplicate_column reason above. Null reads as "no
	// requeued check is pending", the state of every older row.
	async (db) => {
		await db.exec("ALTER TABLE tasks ADD COLUMN check_retries bigint");
	},
	// OTTR-1492 the gate-slot grant record (docs/specs/gate-slot-grant-reset.md): the
	// turn row id whose run recorded a gate-slot grant. The jam bound restarts its
	// consecutive-restart count for the settle whose turn id matches, so a granted run
	// (suite ran, next class queued) is not a jam. Same additive convergence as the
	// SQLite ProjectStore.addColumn path; outside projectStepOne for the
	// duplicate_column reason above. Null reads as "no grant recorded", the state of
	// every older row.
	async (db) => {
		await db.exec("ALTER TABLE tasks ADD COLUMN gate_slot_grant_turn bigint");
	},
	// OTTR-1567 the code scanning rule-hold link (docs/specs/code-scanning-watch.md
	// "Appends and removal"): one row per live watcher card, so a started card
	// holds its rule against duplicate filing even after its alert rows die on an
	// earlier tick. The same table the SQLite fresh DDL creates; both engines
	// converge because fresh databases run every step.
	async (db) => {
		await db.exec(
			"CREATE TABLE code_scan_card (task_id text PRIMARY KEY, rule text NOT NULL, filed_at bigint NOT NULL)",
		);
	},
	// OTTR-1776 (docs/specs/project-supervisor.md part 2): each dependency carries its
	// reason — a nullable JSON map of dependsOn id → { kind, text }. The same additive
	// convergence the SQLite ProjectStore.addColumn path runs. Fresh databases get the
	// column from this step too (every step runs on them); null reads as "no reasons",
	// the state of every older row.
	async (db) => {
		await db.exec("ALTER TABLE tasks ADD COLUMN depends_why text");
	},
	// OTTR-1758 the merge companions (docs/specs/merge-batch.md): the finished cards
	// this card's merge turn also carries, nullable JSON text. Same additive convergence
	// as the SQLite ProjectStore.addColumn path; null reads as "not chosen yet".
	async (db) => {
		await db.exec("ALTER TABLE tasks ADD COLUMN merge_batch text");
	},
	// OTTR-1681 (docs/specs/api-keys.md "Replies" and "Turns"): the park reason of a turn
	// that ended on the agent's own question, and the mark of a card that a limited key
	// wrote to. Same additive convergence as the SQLite ProjectStore.addColumn path;
	// outside projectStepOne for the duplicate_column reason above. Null and 0 read as
	// "neither", the state of every older row.
	async (db) => {
		await db.exec("ALTER TABLE turns ADD COLUMN agent_ask text");
		await db.exec(
			"ALTER TABLE tasks ADD COLUMN key_limited bigint NOT NULL DEFAULT 0",
		);
		await db.exec(
			"ALTER TABLE tasks ADD COLUMN fresh_session bigint NOT NULL DEFAULT 0",
		);
	},
	// OTTR-1817: older rows have no video proof.
	async (db) => {
		await db.exec(
			"ALTER TABLE tasks ADD COLUMN videos text NOT NULL DEFAULT '[]'",
		);
	},
];

/** One legacy backlog lead row's convergence write (OTTR-1252): the waiting
 * form, queued_at stamped from the row's updated_at. The SQLite open and the
 * PostgreSQL step share the statement so both engines converge identically. */
export const CONVERGE_LEAD_WAIT_SQL =
	"UPDATE tasks SET stage = 'todo', state = 'queued', waits_validation = 1, queued_at = updated_at, needs_reason = NULL, asked = NULL WHERE id = ?";

/** Candidate findings become persisted outcomes only after a non-cancelled run
 * reaches done. Settlement reads candidates separately before this boundary.
 * Both migrations and the queued store read use this query. */
export const APPLIED_VALIDATION_OUTCOME_ROWS_SQL = `SELECT f.prompt AS prompt, f.id AS finding_order,
	f.card_id AS card_id, c.created_at AS created_at, c.kind AS kind,
	c.follow_up_of AS follow_up_of
FROM review_findings f
JOIN tasks c ON c.id = f.card_id
WHERE f.prompt LIKE 'Validation: #%'
	AND c.kind = 'validation' AND c.stage = 'done' AND c.cancelled_at IS NULL`;

/** The query surface that both database drivers implement. */
type OutcomeRowsDb = {
	query(sql: string): { all(): Promise<unknown[]> };
};

type ValidationOutcomeRowDb = {
	prompt: string;
	finding_order: number;
	card_id: string;
	created_at: number | null;
	kind: string;
	follow_up_of: string | null;
};

/** Reads completed-run outcomes for the shared selector. Runtime callers must
 * use ProjectStore.appliedValidationOutcomes to preserve transaction isolation. */
export async function selectAppliedValidationOutcomeRows(
	db: OutcomeRowsDb,
): Promise<ValidationOutcomeRow[]> {
	const rows = (await db
		.query(APPLIED_VALIDATION_OUTCOME_ROWS_SQL)
		.all()) as ValidationOutcomeRowDb[];
	return rows.map((row) => ({
		prompt: row.prompt,
		order: Number(row.finding_order),
		cardId: row.card_id,
		cardCreatedAt: row.created_at,
		cardKind: row.kind,
		cardFollowUpOf: row.follow_up_of,
	}));
}

/** How many versioned steps the store's own project migrations carry. The PG
 * tests probe rollback behavior on the next free version, so their probe steps
 * never collide with a version the store already recorded. */
export const projectMigrationCount = projectMigrations.length;

export const projectStepTwo: readonly string[] = [
	"ALTER TABLE pr_review ADD COLUMN posted_via text",
];

// Step 4's convergence statements: outside-issue provenance plus the
// code_scan_alert table with the deployed index shape (OTTR-1331). Kept as
// data so src/postgresSchema.test.ts can scan the surface it converges on.
export const projectStepFour: readonly string[] = [
	`ALTER TABLE tasks ADD COLUMN source_issue text`,
	`UPDATE tasks SET source_issue = (
		SELECT CAST(w.number AS text) FROM issue_watch w WHERE w.task_id = tasks.id
		LIMIT 1
	) WHERE source_issue IS NULL
		AND EXISTS (SELECT 1 FROM issue_watch w WHERE w.task_id = tasks.id)`,
	`UPDATE tasks SET source_issue = (
		SELECT j.issue_key FROM jira_imports j WHERE j.task_id = tasks.id
		LIMIT 1
	) WHERE source_issue IS NULL
		AND EXISTS (SELECT 1 FROM jira_imports j WHERE j.task_id = tasks.id)`,
	`CREATE TABLE code_scan_alert (
		number bigint PRIMARY KEY, rule text NOT NULL, task_id text NOT NULL,
		severity text NOT NULL, path text NOT NULL, line bigint NOT NULL,
		url text NOT NULL, message text NOT NULL,
		skipped bigint NOT NULL DEFAULT 0 CHECK (skipped IN (0,1)),
		filed_at bigint NOT NULL, card_filed_at bigint NOT NULL
	)`,
	"CREATE INDEX idx_code_scan_alert_task ON code_scan_alert (task_id)",
	"CREATE INDEX idx_code_scan_alert_card_filed ON code_scan_alert (card_filed_at)",
];

// Step 1 maps the fully opened d4a617f SQLite oracle plus insertion_ordinal.
export const projectStepOne: readonly string[] = [
	`CREATE TABLE ask_drafts (
		task_id text PRIMARY KEY, fp text NOT NULL, answers text NOT NULL, at bigint NOT NULL
	)`,
	`CREATE TABLE events (
		id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
		at bigint NOT NULL, task_id text,
		kind text NOT NULL CHECK (kind IN ('create','stage','state','error')),
		from_value text, to_value text, detail text
	)`,
	`CREATE TABLE fork_branch (
		fork_id bigint NOT NULL, branch_hash text NOT NULL, branch text NOT NULL,
		head text, analyzed_head text, first_pending_at bigint, last_run_at bigint,
		last_error text, retries bigint NOT NULL DEFAULT 0, hold_prs text, hold_base text,
		PRIMARY KEY (fork_id, branch_hash)
	)`,
	`CREATE TABLE fork_hold (
		fork_id bigint NOT NULL, branch_hash text NOT NULL, sha text NOT NULL,
		pr bigint NOT NULL, pr_head text NOT NULL,
		released bigint NOT NULL DEFAULT 0 CHECK (released IN (0,1)),
		PRIMARY KEY (fork_id, branch_hash, sha)
	)`,
	`CREATE TABLE fork_runs (started_at bigint NOT NULL, fork_id bigint NOT NULL)`,
	`CREATE TABLE issue_watch (
		number bigint PRIMARY KEY, task_id text,
		labelled bigint NOT NULL DEFAULT 0, filed_at bigint NOT NULL
	)`,
	`CREATE TABLE jira_imports (
		site text NOT NULL, issue_key text NOT NULL, task_id text NOT NULL,
		filed_at bigint NOT NULL, PRIMARY KEY (site, issue_key)
	)`,
	`CREATE TABLE pr_review (
		number bigint PRIMARY KEY, task_id text, head text NOT NULL, first_seen_at bigint NOT NULL,
		reviewed_head text, posted_head text, posted_url text, posted_login text, posted_event text,
		state text NOT NULL CHECK (state IN ('open','closed','merged')),
		draft bigint NOT NULL, title text NOT NULL, post_error text, comments_at bigint,
		comments_unseen bigint NOT NULL DEFAULT 0
	)`,
	`CREATE TABLE pr_review_runs (
		id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
		number bigint NOT NULL, started_at bigint NOT NULL, head text NOT NULL,
		done bigint NOT NULL DEFAULT 0, blocking bigint NOT NULL DEFAULT 1
	)`,
	`CREATE TABLE review_findings (
		id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
		card_id text NOT NULL, prompt text NOT NULL, model text, rank bigint,
		security text, created_at bigint NOT NULL, UNIQUE(card_id, prompt)
	)`,
	`CREATE TABLE settings (key text PRIMARY KEY, value text NOT NULL)`,
	`CREATE TABLE tasks (
		id text PRIMARY KEY, title text, prompt text,
		stage text NOT NULL CHECK (stage IN ('todo','in_progress','merging','done','backlog')),
		state text NOT NULL CHECK (state IN ('queued','preparing','running','needs_you','idle')),
		needs_reason text, pending_prompt text, branch text, base text, worktree text,
		session_id text, summary text, details text, report text,
		research bigint NOT NULL DEFAULT 0, research_steps text NOT NULL DEFAULT 'unknown',
		created_at bigint NOT NULL, updated_at bigint NOT NULL, queued_at bigint, cancelled_at bigint,
		images text NOT NULL DEFAULT '[]', pending_images text NOT NULL DEFAULT '[]',
		shots text NOT NULL DEFAULT '[]', release_version text, release_notes text, session_title text,
		asked text, gate text, prompt_author text NOT NULL DEFAULT 'user', model text,
		kept_files text NOT NULL DEFAULT '[]', follow_up_of text, push_sha text,
		update_ids text NOT NULL DEFAULT '[]', update_merge_approved bigint NOT NULL DEFAULT 0,
		revision bigint NOT NULL DEFAULT 1, insertion_ordinal bigint,
		commits bigint, done_at bigint, topic text, depends_on text NOT NULL DEFAULT '[]',
		diff_files text, diff_text text, work_check_log text NOT NULL DEFAULT '[]',
		work_check_sendbacks bigint NOT NULL DEFAULT 0, work_check_head text, work_check_report text,
		fork_merge_approved bigint NOT NULL DEFAULT 0, priority text, close_candidate text,
		update_merge_head text, fork_merge_head text, hold_head text, pending_by text,
		push_retries bigint NOT NULL DEFAULT 0, pr_number bigint, pr_url text, pr_head_sha text,
		source_pr_number bigint, source_pr_url text, source_pr_head_ref text, source_pr_head_sha text,
		source_pr_cross_repo bigint NOT NULL DEFAULT 0, source_pr_dependabot bigint NOT NULL DEFAULT 0,
		source_pr_superseded bigint NOT NULL DEFAULT 0, follow_up_pr_number bigint, follow_up_pr_url text,
		pr_watch_at bigint, pending_feedback bigint NOT NULL DEFAULT 0, title_source text,
		kind text NOT NULL DEFAULT 'work', hold_until bigint, hold_provider text, hold_window text,
		hold_attempts bigint NOT NULL DEFAULT 0, hold_set_at bigint, starred bigint NOT NULL DEFAULT 0,
		merge_head text, follow_up_of_project text, context_tokens bigint,
		uncommitted_files text NOT NULL DEFAULT '[]', proposal_summary text,
		findings_checked_at bigint, lead_at_done bigint, validated_at bigint,
		ci_pr_answered_key text, ci_pr_answered_info text
	)`,
	`CREATE TABLE trending_verdict (
		repo text PRIMARY KEY,
		verdict text NOT NULL CHECK (verdict IN ('filed','no_fit','deferred')),
		reason text NOT NULL, rejected_by_user bigint NOT NULL DEFAULT 0,
		first_seen_at bigint NOT NULL, judged_at bigint NOT NULL,
		scout_card_id text, proposal_card_id text
	)`,
	`CREATE TABLE turns (
		id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY, task_id text NOT NULL,
		kind text NOT NULL CHECK (kind IN ('work','merge')), prompt text NOT NULL,
		input text, input_by text, started_at bigint NOT NULL, ended_at bigint, pid bigint,
		exit_code bigint, outcome text, summary text, details text, question text, error text,
		model text, dispatched_model text, layer text, ran_on text, tokens_in bigint,
		tokens_out bigint, cache_read bigint, cache_write bigint, cost double precision, log_offset bigint
	)`,
	"CREATE INDEX idx_events_at ON events (at)",
	"CREATE INDEX idx_events_task ON events (task_id)",
	"CREATE INDEX idx_fork_runs_at ON fork_runs (started_at)",
	"CREATE INDEX idx_issue_watch_filed_at ON issue_watch (filed_at)",
	"CREATE INDEX idx_pr_review_runs_at ON pr_review_runs (started_at)",
	"CREATE UNIQUE INDEX idx_tasks_insertion_ordinal ON tasks (insertion_ordinal)",
	"CREATE INDEX idx_turns_task_id ON turns (task_id)",
];

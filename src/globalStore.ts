// Tracker-global key/value store. SQLite keeps .tasks/tracker.db.

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { closeLocked, openLocked, vacuumInto } from "./dblock.ts";
import {
	GATE_SLOT_SUITE_HELD,
	type GateSlotAcquireResult,
} from "./gateSlot.ts";
import { databaseConfig } from "./postgresConfig.ts";
import {
	getPostgresDatabase,
	PostgresDatabase,
	type StoreDatabase,
} from "./postgresDriver.ts";
import { initializeGlobalSchema } from "./postgresSchema.ts";
import type {
	GateSlotClass,
	GateSlotHolder,
	GateSlotQueueRow,
	GateSlotView,
} from "./store.ts";
import { StoreQueue } from "./storeQueue.ts";

/** The gate slot lives in rows of gate_slots, one row per holder since
 * OTTR-1552 (docs/specs/full-suite-slot.md "Second suite slot setting"); its
 * waiters share the family id. */
const GATE_SLOT_ID = "host";
/** A queue head's claim older than this is a hand-off that went nowhere: the
 * scheduler claimed the row and never started the card (OTTR-1456 operator
 * rule). The store cannot see the scheduler's dispatch state, so the age is
 * the only stuck signal the grant rule may use. */
const GATE_STALE_CLAIM_MS = 60_000;

/** The global tables in the fresh DDL that converge through the missing-table
 * existence check in open(): the two gate slot tables (OTTR-1387) and the
 * api_keys table (OTTR-1681, docs/specs/api-keys.md). Timestamps are INTEGER
 * epoch ms, turns are INTEGER ids. CREATE TABLE IF NOT EXISTS never updates a
 * live database, so the ordered convergence check re-creates each absent table
 * (the same missing-table pattern the project store runs). The global store
 * keeps no schema version; that mechanism stays untouched. */
const GLOBAL_TABLES: readonly (readonly [string, string])[] = [
	[
		"gate_slots",
		`CREATE TABLE IF NOT EXISTS gate_slots (
			id TEXT NOT NULL,
			holder_project TEXT NOT NULL,
			holder_task TEXT NOT NULL,
			holder_turn INTEGER NOT NULL,
			holder_class TEXT NOT NULL,
			acquired_at INTEGER,
			updated_at INTEGER NOT NULL,
			PRIMARY KEY (holder_project, holder_task, holder_turn)
		)`,
	],
	[
		"gate_slot_queue",
		`CREATE TABLE IF NOT EXISTS gate_slot_queue (
			slot_id TEXT NOT NULL,
			project TEXT NOT NULL,
			task_id TEXT NOT NULL,
			turn INTEGER NOT NULL,
			class TEXT NOT NULL,
			mode TEXT NOT NULL,
			requested_at INTEGER NOT NULL,
			claimed_at INTEGER,
			PRIMARY KEY (slot_id, project, task_id)
		)`,
	],
	[
		"api_keys",
		`CREATE TABLE IF NOT EXISTS api_keys (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL,
			level TEXT NOT NULL CHECK (level IN ('read','write','operate')),
			projects TEXT NOT NULL,
			tenant_id TEXT,
			key_hash TEXT NOT NULL UNIQUE,
			key_prefix TEXT NOT NULL,
			created_at INTEGER NOT NULL,
			expires_at INTEGER,
			last_used_at INTEGER,
			revoked_at INTEGER
		)`,
	],
];

const HOLDER_UPSERT_SQL = `INSERT INTO gate_slots
	(id, holder_project, holder_task, holder_turn, holder_class, acquired_at, updated_at)
	VALUES (?, ?, ?, ?, ?, ?, ?)
	ON CONFLICT(holder_project, holder_task, holder_turn) DO UPDATE SET
		id = excluded.id,
		holder_class = excluded.holder_class,
		acquired_at = excluded.acquired_at,
		updated_at = excluded.updated_at`;

interface GateSlotHolderRow {
	holder_project: string;
	holder_task: string;
	holder_turn: number;
	holder_class: string;
	acquired_at: number;
}

interface GateSlotQueueDbRow {
	slot_id: string;
	project: string;
	task_id: string;
	turn: number;
	class: string;
	mode: string;
	requested_at: number;
	claimed_at: number | null;
}

const QUEUE_HEAD_SQL =
	"SELECT slot_id, project, task_id, turn, class, mode, requested_at, claimed_at FROM gate_slot_queue WHERE slot_id = ? ORDER BY requested_at, task_id LIMIT 1";

function toGateSlotHolder(row: GateSlotHolderRow): GateSlotHolder {
	return {
		project: row.holder_project,
		task: row.holder_task,
		turn: row.holder_turn,
		class: row.holder_class as GateSlotClass,
		acquiredAt: row.acquired_at,
	};
}

function toGateSlotQueueRow(row: GateSlotQueueDbRow): GateSlotQueueRow {
	return {
		slotId: row.slot_id,
		project: row.project,
		task: row.task_id,
		turn: row.turn,
		class: row.class as GateSlotClass,
		mode: row.mode as GateSlotQueueRow["mode"],
		requestedAt: row.requested_at,
		claimedAt: row.claimed_at,
	};
}

/** One stored api_keys row: the snake_case shape the SELECT returns. */
interface ApiKeyDbRow {
	id: string;
	name: string;
	level: string;
	projects: string;
	tenant_id: string | null;
	key_hash: string;
	key_prefix: string;
	created_at: number;
	expires_at: number | null;
	last_used_at: number | null;
	revoked_at: number | null;
}

/** A limited key's access level; each level includes the one before
 * (docs/specs/api-keys.md "Levels"). */
export type ApiKeyLevel = "read" | "write" | "operate";

/** One limited API key (docs/specs/api-keys.md) as the callers read it: the
 * api_keys row with camelCase fields. The raw key never reaches this store. */
export interface ApiKeyRow {
	id: string;
	name: string;
	level: ApiKeyLevel;
	/** `["*"]` (all projects) or a list of project names; stored as JSON text. */
	projects: string[];
	/** Always null on self-hosted; the column exists so hosted mode can enable keys later without a migration. */
	tenantId: string | null;
	/** sha256 of the raw key, hex. */
	keyHash: string;
	/** `ottr_` + 8 chars, for display. */
	keyPrefix: string;
	createdAt: number;
	expiresAt: number | null;
	lastUsedAt: number | null;
	revokedAt: number | null;
}

function toApiKey(row: ApiKeyDbRow): ApiKeyRow {
	return {
		id: row.id,
		name: row.name,
		level: row.level as ApiKeyLevel,
		projects: JSON.parse(row.projects) as string[],
		tenantId: row.tenant_id,
		keyHash: row.key_hash,
		keyPrefix: row.key_prefix,
		createdAt: row.created_at,
		expiresAt: row.expires_at,
		lastUsedAt: row.last_used_at,
		revokedAt: row.revoked_at,
	};
}

export class GlobalStore {
	private readonly queue: StoreQueue;

	private constructor(private db: StoreDatabase) {
		this.queue =
			db instanceof PostgresDatabase
				? db.createQueue()
				: new StoreQueue({
						begin: () => db.exec("BEGIN IMMEDIATE"),
						commit: () => db.exec("COMMIT"),
						rollback: () => db.rollback(),
					});
	}

	static async open(root: string): Promise<GlobalStore> {
		if (databaseConfig().backend === "postgres") {
			const db = await getPostgresDatabase("ottr_global");
			try {
				await initializeGlobalSchema(db);
				return new GlobalStore(db);
			} catch (error) {
				await db.close();
				throw error;
			}
		}
		const dir = resolve(root);
		mkdirSync(join(dir, ".tasks"), { recursive: true });
		// Keep a fresh checkout's boot from leaving an untracked .tasks dir (mirrors ProjectStore.init).
		const taskIgnore = join(dir, ".tasks", ".gitignore");
		if (!existsSync(taskIgnore)) writeFileSync(taskIgnore, "*\n");
		const dbPath = join(dir, ".tasks", "tracker.db");
		// Shared durability/perf and single-instance sequence with ProjectStore.open
		// (R2-9): WAL + busy_timeout + synchronous NORMAL, then the lock, which
		// throws StoreLockedError naming the live holder.
		const db = await openLocked(dbPath);
		try {
			await db.exec(
				"CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);",
			);
			// The gate slot tables (OTTR-1387) and api_keys (OTTR-1681): fresh
			// databases get them with kv, older tracker.db files converge here —
			// the ordered existence check creates each absent table (the project
			// store's missing-table pattern; CREATE TABLE IF NOT EXISTS alone
			// never updates a live database).
			for (const [table, ddl] of GLOBAL_TABLES) {
				const existing = await db
					.query<{ name: string }, [string]>(
						"SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
					)
					.get(table);
				if (existing === null) await db.exec(ddl);
			}
			// OTTR-1552 convergence: a pre-1552 database keeps the one-row shape
			// (PRIMARY KEY id). Rebuild it into the multi-holder shape in one
			// transaction — create the new table, carry the live holder rows over
			// by explicit columns, verify the row count, swap (the
			// constraint-rebuild pattern). The column set does not change.
			const shape = await db
				.query<{ sql: string }, [string]>(
					"SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?",
				)
				.get("gate_slots");
			if (
				shape !== null &&
				shape.sql.includes("id TEXT PRIMARY KEY") &&
				!shape.sql.includes("PRIMARY KEY (holder_project")
			) {
				await db.exec("BEGIN IMMEDIATE");
				try {
					await db.exec(`CREATE TABLE gate_slots_v2 (
						id TEXT NOT NULL,
						holder_project TEXT NOT NULL,
						holder_task TEXT NOT NULL,
						holder_turn INTEGER NOT NULL,
						holder_class TEXT NOT NULL,
						acquired_at INTEGER,
						updated_at INTEGER NOT NULL,
						PRIMARY KEY (holder_project, holder_task, holder_turn)
					)`);
					const carried = await db.run(
						`INSERT INTO gate_slots_v2
							(id, holder_project, holder_task, holder_turn, holder_class, acquired_at, updated_at)
						SELECT id, holder_project, holder_task, holder_turn, holder_class, acquired_at, updated_at
						FROM gate_slots
						WHERE holder_project IS NOT NULL AND holder_task IS NOT NULL
							AND holder_turn IS NOT NULL AND holder_class IS NOT NULL`,
					);
					const kept = await db
						.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM gate_slots_v2")
						.get();
					if (kept === null || kept.n !== carried.changes)
						throw new Error(
							`gate_slots rebuild lost rows: carried ${carried.changes}, kept ${kept === null ? "none" : kept.n}`,
						);
					await db.exec("DROP TABLE gate_slots");
					await db.exec("ALTER TABLE gate_slots_v2 RENAME TO gate_slots");
					await db.exec("COMMIT");
				} catch (error) {
					await db.exec("ROLLBACK");
					throw error;
				}
			}
			return new GlobalStore(db);
		} catch (error) {
			await closeLocked(db);
			throw error;
		}
	}

	async transaction<T>(work: () => T | Promise<T>): Promise<T> {
		// Public callbacks can have external effects. Never repeat them after connection loss.
		return this.queue.transaction(work, { replay: false });
	}

	/** Moves on each write that changed data. The scheduler tick reads it, so a slot
	 * write ships within one tick (OTTR-1670, OTTR-1584). */
	get writeMark(): number {
		return this.db.writeMark;
	}

	async get<T>(key: string): Promise<T | null> {
		return this.queue.run(async () => {
			const row = await this.db
				.query<{ value: string }, [string]>(
					"SELECT value FROM kv WHERE key = ?",
				)
				.get(key);
			if (row === null) return null;
			try {
				return JSON.parse(row.value) as T;
			} catch {
				return null; // Only corrupt JSON degrades to null; database errors propagate.
			}
		});
	}

	async set(key: string, value: unknown): Promise<void> {
		return this.queue.run(async () => {
			await this.db
				.query(
					"INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
				)
				.run(key, JSON.stringify(value));
		});
	}

	/** Writes only a changed value. An unchanged write would move writeMark, and the
	 * seen prune of each publish would then keep an idle board rebuilding (OTTR-1584). */
	async update<T>(key: string, modify: (current: T | null) => T): Promise<T> {
		return this.transaction(async () => {
			const current = await this.get<T>(key);
			// Serialized before modify, which can change `current` in place.
			const before = JSON.stringify(current);
			const next = modify(current);
			if (JSON.stringify(next) !== before) await this.set(key, next);
			return next;
		});
	}

	/** Every active holder row, oldest first (OTTR-1552: one row per holder).
	 * Empty when the gate is free. Part of the gate-slot store surface
	 * (GateSlotGlobalStore), so the service layer and the routes read it too.
	 * The read runs on the store queue (send-back 3): a direct read could sit
	 * between the DELETE and INSERT of a class swap — bun:sqlite is sync, so
	 * only the queue serializes the read against another task's async
	 * transaction — and the settle uses this list to decide whether a
	 * reservation exists. */
	async gateSlotHolderRows(): Promise<GateSlotHolder[]> {
		return this.queue.run(async () => await this.gateSlotHolderRowsRaw());
	}

	/** The raw holder read for callers already inside a queue task (the
	 * full-state snapshot; a nested queue.run would deadlock). */
	private async gateSlotHolderRowsRaw(): Promise<GateSlotHolder[]> {
		const rows = await this.db
			.query<GateSlotHolderRow, [string]>(
				"SELECT holder_project, holder_task, holder_turn, holder_class, acquired_at FROM gate_slots WHERE id = ? ORDER BY acquired_at, holder_turn",
			)
			.all(GATE_SLOT_ID);
		return rows.map(toGateSlotHolder);
	}

	/** The suite-slot capacity (OTTR-1552): the kv key `gate.suiteSlots`.
	 * Unset, corrupt, or below 1 reads as 1 — exactly the pre-1552 behavior.
	 * Values above 8 clamp to 8: the measurement supported 2, and a huge count
	 * would recreate the pre-slot host overload. */
	private async gateSlotCapacity(): Promise<number> {
		const row = await this.db
			.query<{ value: string }, [string]>("SELECT value FROM kv WHERE key = ?")
			.get("gate.suiteSlots");
		if (row === null) return 1;
		try {
			const parsed: unknown = JSON.parse(row.value);
			const n = typeof parsed === "number" ? parsed : NaN;
			if (!Number.isInteger(n) || n < 1) return 1;
			return Math.min(n, 8);
		} catch {
			return 1;
		}
	}

	/** The suite-slot capacity setting (see gateSlotCapacity). One queued read;
	 * the acquire re-checks the capacity inside its own transaction. */
	async gateSlotSuiteSlots(): Promise<number> {
		return this.queue.run(async () => await this.gateSlotCapacity());
	}

	/** Stores the suite-slot capacity setting. The stored value clamps like the
	 * read path, so a junk write can never widen the gate. */
	async gateSlotSetSuiteSlots(n: number): Promise<void> {
		const value =
			typeof n === "number" && Number.isInteger(n) && n >= 1
				? Math.min(n, 8)
				: 1;
		await this.queue.run(async () => {
			// Fail-safe for the claim-to-clear window (OTTR-1552 send-back 3):
			// the queue pass verifies the grant rules inside its claim
			// transaction and then clears the card's hold outside the global
			// store, so a capacity change between the claim and the clear could
			// start a card that cannot acquire. While any queue row is claimed,
			// a capacity change refuses; the claim lives seconds and the admin
			// retries.
			const claimed = await this.db
				.query<{ n: number }, [string]>(
					"SELECT COUNT(*) AS n FROM gate_slot_queue WHERE slot_id = ? AND claimed_at IS NOT NULL",
				)
				.get(GATE_SLOT_ID);
			if (Number(claimed?.n ?? 0) > 0)
				throw new Error(
					"a gate-slot queue claim is in flight; retry the capacity change in a moment",
				);
			await this.set("gate.suiteSlots", value);
		});
	}

	/** Upserts one waiter row, keeping the oldest requestedAt (the restarted
	 * card's place) while the re-request refreshes the row's turn id: the turn
	 * always names the card's live turn, so the release's liveness gate reads a
	 * fresh id (OTTR-1387). The poll upsert clears a stale claim; the queue
	 * stamp leaves a claim alone, because a claimed head's first acquire grants
	 * through it. The refresh only moves forward (stale-run-queue-overwrite,
	 * OTTR-1414): turn ids are per-task autoincrements, so a turn below the
	 * row's current one is a superseded predecessor, and its late attempt must
	 * be a no-op — an overwrite would hand the row to a dead turn, which the
	 * next sweep then deletes, destroying the reservation. The WHERE skips the
	 * whole update on a stale hand, claimed_at included. */
	private async upsertGateSlotWaiter(g: {
		project: string;
		task: string;
		turn: number;
		class: GateSlotClass;
		now: number;
		mode: GateSlotQueueRow["mode"];
	}): Promise<void> {
		await this.db.run(
			`INSERT INTO gate_slot_queue
				(slot_id, project, task_id, turn, class, mode, requested_at, claimed_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
			ON CONFLICT(slot_id, project, task_id) DO UPDATE SET
				mode = excluded.mode,
				class = excluded.class,
				turn = excluded.turn${g.mode === "poll" ? ",\n\t\t\t\tclaimed_at = NULL" : ""}
			WHERE excluded.turn >= gate_slot_queue.turn`,
			[GATE_SLOT_ID, g.project, g.task, g.turn, g.class, g.mode, g.now],
		);
	}

	/** The gate slot state for logs and the card drawer (OTTR-1387): the oldest
	 * holder row (OTTR-1552 keeps the one-field shape for its pinned readers;
	 * the full list rides gateSlotHolderRows), plus every waiter in
	 * first-requested order (ties break by task). One transaction over the
	 * global database only (no cross-store awaits — see gateSlotRelease). */
	async gateSlotView(): Promise<GateSlotView> {
		return this.queue.run(async () => {
			const holders = await this.gateSlotHolderRowsRaw();
			return await this.gateSlotViewRows(holders);
		});
	}

	/** The view rows without the serialization wrapper; the caller holds the
	 * read order (gateSlotView and gateSlotFullState). */
	private async gateSlotViewRows(
		holders: GateSlotHolder[],
	): Promise<GateSlotView> {
		const holder = holders[0] ?? null;
		const queue = (
			await this.db
				.query<GateSlotQueueDbRow, [string]>(
					"SELECT slot_id, project, task_id, turn, class, mode, requested_at, claimed_at FROM gate_slot_queue WHERE slot_id = ? ORDER BY requested_at, task_id",
				)
				.all(GATE_SLOT_ID)
		).map(toGateSlotQueueRow);
		return { holder, queue };
	}

	/** One transaction, over the global database only — it never takes a
	 * callback, never awaits another store, and never promotes a waiter (the
	 * service layer owns liveness and the queue advance, outside every
	 * transaction; see docs/specs/full-suite-slot.md "Identity, liveness, and
	 * sweeps"). The holder's own (project, task, turn) re-acquires
	 * idempotently — turn ids are per-project autoincrements, so the turn number
	 * alone never identifies the holder across projects. A free slot grants when
	 * no waiter waits or the requester's own row is the current head, any mode,
	 * claimed or not (a claim only marks the scheduler's hand-off; it never
	 * gates the grant, so an expired claim cannot stall the head). Everything
	 * else upserts a poll waiter and answers queued. The position counts the
	 * holder as first place, then the queue's (requestedAt, task) order, so the
	 * first waiter of a held slot reads position 2. */
	async gateSlotAcquire(g: {
		project: string;
		task: string;
		turn: number;
		class: GateSlotClass;
		now: number;
	}): Promise<GateSlotAcquireResult> {
		return this.transaction(async () => {
			// The base contract (OTTR-1552 send-back 3): the holder's own
			// (project, task, turn) re-acquires idempotently, ANY class, and the
			// held row stays exactly as it is. Turn ids are per-project
			// autoincrements, so the turn number alone never identifies the
			// holder across projects.
			const holders = await this.gateSlotHolderRowsRaw();
			const heldCount = holders.length;
			const own = holders.find(
				(h) =>
					h.project === g.project && h.task === g.task && h.turn === g.turn,
			);
			if (own !== undefined) {
				// OTTR-1699 operator decision: a holder that asks for the class
				// mutation while its row holds a suite unit is refused — no
				// write, no queue row. The tool releases and re-acquires; the
				// route maps the refusal to a 409 the tool shows like every
				// other error. Every other re-acquire of a holder answers
				// granted with the row exactly as it is (a mutation holder's row
				// never downgrades), so no holder ever queues behind itself.
				if (own.class === "suite" && g.class === "mutation")
					return { status: "refused", reason: GATE_SLOT_SUITE_HELD };
				return { status: "granted" };
			}
			// Stale-turn guard (OTTR-1414 guard class): a holder row of the same
			// card naming a HIGHER turn is the card's live replacement. An old
			// acquire that resumes after its replacement took over must not
			// upsert the card's queue row with the dead turn's id (the stamp's
			// refresh moves forward for the same reason) — answer queued without
			// a row write.
			const superseded = holders.some(
				(h) => h.project === g.project && h.task === g.task && h.turn > g.turn,
			);
			if (superseded) return { status: "queued", position: heldCount + 1 };
			const capacity = await this.gateSlotCapacity();
			// OTTR-1552 eligibility on the RAW holder set: a mutation grants only
			// into a fully free gate (a mutation run never shares it), a suite
			// grants into a free suite unit beside suites and never beside a
			// mutation. No row is ever filtered out for the requester — a dead
			// predecessor keeps its place until its own release or the expiry
			// sweep reaps it (send-back 3: no displacement).
			const mutationActive = holders.some((h) => h.class === "mutation");
			const suiteActive = holders.filter((h) => h.class === "suite").length;
			const eligible =
				g.class === "mutation"
					? heldCount === 0
					: !mutationActive && suiteActive < capacity;
			const head = await this.db
				.query<
					Pick<
						GateSlotQueueDbRow,
						"project" | "task_id" | "turn" | "mode" | "claimed_at"
					>,
					[string]
				>(QUEUE_HEAD_SQL)
				.get(GATE_SLOT_ID);
			const ownHead =
				head !== null && head.project === g.project && head.task_id === g.task;
			// Stale-head guard (stale-run-queue-overwrite, OTTR-1414): a head row
			// naming a HIGHER turn belongs to the card's live replacement. A
			// predecessor's acquire must not delete that row or take the slot —
			// before this guard a free slot plus own head granted to the dead
			// turn and destroyed the reservation with it.
			const staleHead = ownHead && head !== null && head.turn > g.turn;
			// A gate grants when the class fits and no waiter waits or the
			// requester's own row is the current head, any mode, claimed or not
			// (a claim only marks the scheduler's hand-off; it never gates the
			// grant, so an expired claim cannot stall the head). Nothing passes
			// an ungranted mutation row: a suite whose head row belongs to
			// another card waits.
			if (eligible && (head === null || (ownHead && !staleHead))) {
				await this.db.run(
					"DELETE FROM gate_slot_queue WHERE slot_id = ? AND project = ? AND task_id = ?",
					[GATE_SLOT_ID, g.project, g.task],
				);
				await this.db.run(HOLDER_UPSERT_SQL, [
					GATE_SLOT_ID,
					g.project,
					g.task,
					g.turn,
					g.class,
					g.now,
					g.now,
				]);
				return { status: "granted" };
			}
			// OTTR-1456 (operator rule): a free gate hands past a stuck queue-mode
			// head. The head's claim marks the scheduler's hand-off; when that
			// claim is more than 60 seconds old and the row still queues, the
			// hand-off went nowhere. The first poll waiter in queue order then
			// takes the free unit, because a poll waiter needs no new scheduler
			// pick. A waiting mutation ends the bypass, and only the waiter's own
			// turn takes it. The head row keeps its requested_at, its claim and its place;
			// its own acquire still grants through the head rule above. The
			// scheduler's dispatch state (a card that runs, a project's parallel
			// limit) lives in the project stores, so this rule cannot see it and
			// stays poll-only (operator fallback: ship the first rule alone).
			if (
				eligible &&
				head !== null &&
				!ownHead &&
				head.mode === "queue" &&
				head.claimed_at !== null &&
				g.now - head.claimed_at > GATE_STALE_CLAIM_MS
			) {
				const first = await this.db
					.query<{ project: string; task_id: string; turn: number }, [string]>(
						"SELECT project, task_id, turn FROM gate_slot_queue WHERE slot_id = ? AND (mode = 'poll' OR class = 'mutation') ORDER BY requested_at, task_id LIMIT 1",
					)
					.get(GATE_SLOT_ID);
				if (
					first !== null &&
					first.project === g.project &&
					first.task_id === g.task &&
					first.turn === g.turn
				) {
					await this.db.run(
						"DELETE FROM gate_slot_queue WHERE slot_id = ? AND project = ? AND task_id = ?",
						[GATE_SLOT_ID, g.project, g.task],
					);
					await this.db.run(HOLDER_UPSERT_SQL, [
						GATE_SLOT_ID,
						g.project,
						g.task,
						g.turn,
						g.class,
						g.now,
						g.now,
					]);
					return { status: "granted" };
				}
			}
			// The base queue branch: upsert the poll waiter and answer queued.
			// The rank counts every holder RAW (a dead predecessor keeps its
			// place until its release or the expiry sweep reaps it), so the
			// answer's position matches the board stamp's count exactly
			// (send-back 3: no filtered working set).
			return await this.gateSlotQueueAndRank(g, heldCount);
		});
	}

	/** The queue path of gateSlotAcquire, inside its caller's transaction:
	 * upserts the poll waiter and answers queued. The position counts every
	 * holder as places (the caller's own held row included), then the queue's
	 * rank. */
	private async gateSlotQueueAndRank(
		g: {
			project: string;
			task: string;
			turn: number;
			class: GateSlotClass;
			now: number;
		},
		heldCount: number,
	): Promise<{ status: "queued"; position: number }> {
		await this.upsertGateSlotWaiter({ ...g, mode: "poll" });
		const ownRow = await this.db
			.query<{ requested_at: number }, [string, string, string]>(
				"SELECT requested_at FROM gate_slot_queue WHERE slot_id = ? AND project = ? AND task_id = ?",
			)
			.get(GATE_SLOT_ID, g.project, g.task);
		// The upsert keeps the oldest requestedAt; the fallback is unreachable
		// inside this transaction but keeps the ranking defined.
		const requestedAt = ownRow === null ? g.now : ownRow.requested_at;
		const ahead = await this.db
			.query<{ n: number }, [string, number, number, string]>(
				"SELECT COUNT(*) AS n FROM gate_slot_queue WHERE slot_id = ? AND (requested_at < ? OR (requested_at = ? AND task_id < ?))",
			)
			.get(GATE_SLOT_ID, requestedAt, requestedAt, g.task);
		return {
			status: "queued",
			position: Number(ahead?.n ?? 0) + heldCount + 1,
		};
	}

	/** The whole gate state in one serialized read (OTTR-1552 send-back): the
	 * view, every holder row, and the suite capacity, taken at one instant. The
	 * routes, the stamp pass, and the queue advance read this instead of three
	 * separate reads, so a concurrent grant can never mix a holder list from
	 * one instant with a queue from another. */
	async gateSlotFullState(): Promise<{
		view: GateSlotView;
		holders: GateSlotHolder[];
		suiteSlots: number;
	}> {
		return this.queue.run(async () => {
			const holders = await this.gateSlotHolderRowsRaw();
			const view = await this.gateSlotViewRows(holders);
			const suiteSlots = await this.gateSlotCapacity();
			return { view, holders, suiteSlots };
		});
	}

	/** Stamps the board-queue hold's waiter row (mode "queue"), keeping the
	 * oldest requestedAt (the card's place) while the stamp refreshes the row's
	 * turn id to the stamping card's live turn. Idempotent; never grants. One
	 * transaction over the global database only (no cross-store awaits — see
	 * gateSlotRelease). */
	async gateSlotQueueStamp(g: {
		project: string;
		task: string;
		turn: number;
		class: GateSlotClass;
		now: number;
	}): Promise<void> {
		return this.transaction(async () => {
			await this.upsertGateSlotWaiter({ ...g, mode: "queue" });
		});
	}

	/** One transaction, over the global database only — like every gate-slot
	 * store method it never awaits another store, so a settle path may call it
	 * while holding its own project transaction without a lock inversion (see
	 * docs/specs/full-suite-slot.md "Identity, liveness, and sweeps"). Frees the
	 * slot only when the holder matches project, task AND turn exactly, so a
	 * replacement turn's slot is never freed by a predecessor's late settle.
	 * Frees only: it never promotes a waiter and never sweeps rows — the
	 * service layer owns liveness and the queue advance. A non-holder or
	 * wrong-turn release changes nothing. */
	async gateSlotRelease(
		project: string,
		task: string,
		turn: number,
		now: number,
	): Promise<{ freed: boolean }> {
		void now; // Pinned signature: the delete needs no clock.
		return this.transaction(async () => {
			// The exact (project, task, turn) delete frees only this holder's row;
			// another holder's slot never moves (OTTR-1552).
			const res = await this.db.run(
				"DELETE FROM gate_slots WHERE id = ? AND holder_project = ? AND holder_task = ? AND holder_turn = ?",
				[GATE_SLOT_ID, project, task, turn],
			);
			return { freed: res.changes > 0 };
		});
	}

	/** One transaction, over the global database only (no cross-store awaits —
	 * see gateSlotRelease). Leaves the caller's own queue: deletes the waiter
	 * row whose (project, task, turn) matches exactly, any mode — a refused
	 * park abandons the acquire loop's poll row, a re-checked park the stamp's
	 * queue row, and either would sit at the queue head and block other turns
	 * from a free slot until this turn retries or ends (OTTR-1669 send-back).
	 * A row naming a higher turn is the card's live replacement's (the
	 * stale-turn guard) and survives; the holder row is not a waiter row and
	 * stays. Frees only: it never promotes a waiter and never sweeps. */
	async gateSlotLeaveQueue(g: {
		project: string;
		task: string;
		turn: number;
	}): Promise<{ left: boolean }> {
		return this.transaction(async () => {
			const res = await this.db.run(
				"DELETE FROM gate_slot_queue WHERE slot_id = ? AND project = ? AND task_id = ? AND turn = ?",
				[GATE_SLOT_ID, g.project, g.task, g.turn],
			);
			return { left: res.changes > 0 };
		});
	}

	/** One transaction, over the global database only (no cross-store awaits —
	 * see gateSlotRelease). Cancel-only release: frees the slot when the holder
	 * matches project and task, any turn, because a cancelled card can never
	 * have a live replacement turn to name. */
	async gateSlotReleaseHolderOfTask(
		project: string,
		task: string,
		now: number,
	): Promise<{ freed: boolean }> {
		void now; // Pinned signature: the delete needs no clock.
		return this.transaction(async () => {
			// The cancel release frees every holder row of the task, any turn —
			// and only that task's rows (OTTR-1552).
			const res = await this.db.run(
				"DELETE FROM gate_slots WHERE id = ? AND holder_project = ? AND holder_task = ?",
				[GATE_SLOT_ID, project, task],
			);
			return { freed: res.changes > 0 };
		});
	}

	/** One transaction, over the global database only (no cross-store awaits —
	 * see gateSlotRelease). Compare-and-set: claims the queue's current head row
	 * (rank 1, mode "queue", unclaimed) by stamping claimed_at, so the tick's
	 * queue pass hands the freed slot to exactly one card. Any other shape
	 * answers unclaimed and changes nothing. */
	async gateSlotClaimHead(
		project: string,
		task: string,
		now: number,
		opts?: { expectClass?: GateSlotClass },
	): Promise<{ claimed: boolean }> {
		return this.transaction(async () => {
			const head = await this.db
				.query<GateSlotQueueDbRow, [string]>(QUEUE_HEAD_SQL)
				.get(GATE_SLOT_ID);
			if (
				head === null ||
				head.project !== project ||
				head.task_id !== task ||
				head.mode !== "queue" ||
				head.claimed_at !== null
			)
				return { claimed: false };
			if (opts?.expectClass !== undefined) {
				// The queue pass's guarded claim (OTTR-1552 send-back): the pass's
				// pre-checks read an older state, so the claim re-checks the grant
				// rules at claim time. A capacity drop, a class change, or a card
				// whose live turn moved past the row must refuse the claim — the
				// hold then stays and the next tick re-evaluates.
				const holders = await this.gateSlotHolderRowsRaw();
				if (
					holders.some(
						(h) =>
							h.project === project && h.task === task && h.turn > head.turn,
					)
				)
					return { claimed: false };
				if (head.class !== opts.expectClass) return { claimed: false };
				const capacity = await this.gateSlotCapacity();
				const mutationActive = holders.some((h) => h.class === "mutation");
				const suiteActive = holders.filter((h) => h.class === "suite").length;
				const fits =
					opts.expectClass === "mutation"
						? holders.length === 0
						: !mutationActive && suiteActive < capacity;
				if (!fits) return { claimed: false };
			}
			await this.db.run(
				"UPDATE gate_slot_queue SET claimed_at = ? WHERE slot_id = ? AND project = ? AND task_id = ?",
				[now, GATE_SLOT_ID, project, task],
			);
			return { claimed: true };
		});
	}

	/** One transaction of pure deletes, over the global database only (no
	 * cross-store awaits — see gateSlotRelease): deletes every named dead waiter
	 * row by its exact (project, task, turn), and frees the holder when it
	 * matches one dead entry on all three fields. The service layer resolves
	 * liveness outside this transaction; the sweep only deletes what it named. */
	async gateSlotSweep(
		dead: readonly {
			project: string;
			task: string;
			turn: number;
			mode: string;
		}[],
	): Promise<{ droppedRows: number; freedHolder: boolean }> {
		return this.transaction(async () => {
			let droppedRows = 0;
			let freedHolder = false;
			for (const entry of dead) {
				if (entry.mode === "holder") {
					// The holder entry frees on the exact triple, which the holder
					// row itself proves — no waiter row to re-read. The exact delete
					// touches only this holder's row (OTTR-1552).
					const res = await this.db.run(
						"DELETE FROM gate_slots WHERE id = ? AND holder_project = ? AND holder_task = ? AND holder_turn = ?",
						[GATE_SLOT_ID, entry.project, entry.task, entry.turn],
					);
					if (res.changes > 0) freedHolder = true;
					continue;
				}
				// Commit-time revalidation (the sweep-transition blocker): the
				// judgment rode a snapshot, and the row may have transitioned while
				// the liveness reads ran — a poll row that stamped itself to
				// queue-mode, or one whose turn a restart refreshed. Re-read the
				// row and delete only when its turn AND mode still match the
				// judged shape; a transitioned row is alive under another rule,
				// and the next read re-judges it.
				const row = await this.db
					.query<{ turn: number; mode: string }, [string, string, string]>(
						"SELECT turn, mode FROM gate_slot_queue WHERE slot_id = ? AND project = ? AND task_id = ?",
					)
					.get(GATE_SLOT_ID, entry.project, entry.task);
				if (row === null || row.turn !== entry.turn || row.mode !== entry.mode)
					continue;
				const res = await this.db.run(
					"DELETE FROM gate_slot_queue WHERE slot_id = ? AND project = ? AND task_id = ? AND turn = ?",
					[GATE_SLOT_ID, entry.project, entry.task, entry.turn],
				);
				droppedRows += res.changes;
				if (!freedHolder) {
					const freed = await this.db.run(
						"DELETE FROM gate_slots WHERE id = ? AND holder_project = ? AND holder_task = ? AND holder_turn = ?",
						[GATE_SLOT_ID, entry.project, entry.task, entry.turn],
					);
					if (freed.changes > 0) freedHolder = true;
				}
			}
			return { droppedRows, freedHolder };
		});
	}

	/** Clears claims older than maxAgeMs and returns the affected
	 * "project/task" pairs: a claimed head whose card never started stops
	 * blocking the grant path (OTTR-1387's stale-claim reap). One transaction
	 * over the global database only (no cross-store awaits — see
	 * gateSlotRelease). */
	async gateSlotClaimExpire(now: number, maxAgeMs: number): Promise<string[]> {
		return this.transaction(async () => {
			const cutoff = now - maxAgeMs;
			const stale = (
				await this.db
					.query<{ project: string; task_id: string }, [string, number]>(
						"SELECT project, task_id FROM gate_slot_queue WHERE slot_id = ? AND claimed_at IS NOT NULL AND claimed_at < ?",
					)
					.all(GATE_SLOT_ID, cutoff)
			).map((row) => `${row.project}/${row.task_id}`);
			if (stale.length > 0)
				await this.db.run(
					"UPDATE gate_slot_queue SET claimed_at = NULL WHERE slot_id = ? AND claimed_at IS NOT NULL AND claimed_at < ?",
					[GATE_SLOT_ID, cutoff],
				);
			return stale;
		});
	}

	/** Deletes every queue row of the task (a cancelled or settled card never
	 * waits for the slot again). The holder row is the cancel release's
	 * business (`gateSlotReleaseHolderOfTask`). One transaction over the global
	 * database only (no cross-store awaits — see gateSlotRelease). */
	async gateSlotDropTask(project: string, task: string): Promise<void> {
		return this.transaction(async () => {
			await this.db.run(
				"DELETE FROM gate_slot_queue WHERE slot_id = ? AND project = ? AND task_id = ?",
				[GATE_SLOT_ID, project, task],
			);
		});
	}

	/** Every stored key, oldest first (created_at order). One queued read, like
	 * every store method; the settings list reads these rows — never the hash
	 * beyond this store (docs/specs/api-keys.md). */
	async apiKeys(): Promise<ApiKeyRow[]> {
		return this.queue.run(async () =>
			(
				await this.db
					.query<ApiKeyDbRow, []>(
						"SELECT id, name, level, projects, tenant_id, key_hash, key_prefix, created_at, expires_at, last_used_at, revoked_at FROM api_keys ORDER BY created_at, id",
					)
					.all()
			).map(toApiKey),
		);
	}

	/** Inserts one created key row. The caller owns the id, the sha256 hash and
	 * the display prefix (docs/specs/api-keys.md "Keys"). One queued write; a
	 * duplicate key_hash violates the UNIQUE constraint and throws. */
	async createApiKey(key: ApiKeyRow): Promise<void> {
		await this.queue.run(async () => {
			await this.db.run(
				"INSERT INTO api_keys (id, name, level, projects, tenant_id, key_hash, key_prefix, created_at, expires_at, last_used_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					key.id,
					key.name,
					key.level,
					JSON.stringify(key.projects),
					key.tenantId,
					key.keyHash,
					key.keyPrefix,
					key.createdAt,
					key.expiresAt,
					key.lastUsedAt,
					key.revokedAt,
				],
			);
		});
	}

	/** Marks the key revoked; a revoked row keeps its first time. One queued write. */
	async revokeApiKey(id: string, at: number): Promise<void> {
		await this.queue.run(async () => {
			await this.db.run(
				"UPDATE api_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
				[at, id],
			);
		});
	}

	/** Stamps the key's last use. One queued write. */
	async touchApiKey(id: string, at: number): Promise<void> {
		await this.queue.run(async () => {
			await this.db.run("UPDATE api_keys SET last_used_at = ? WHERE id = ?", [
				at,
				id,
			]);
		});
	}

	/** Snapshot copy of tracker.db for the backup (docs/specs/db-backup.md); `dest` must not exist. */
	async backupTo(dest: string): Promise<void> {
		const db = this.db;
		if (db instanceof PostgresDatabase)
			throw new Error(
				"PostgreSQL backup is operator-owned; SQLite snapshots are unavailable",
			);
		return this.queue.run(async () => {
			await vacuumInto(db, dest, ["kv"]);
		});
	}

	async close(): Promise<void> {
		return this.queue.close(async () => {
			if (this.db instanceof PostgresDatabase) await this.db.close();
			else await closeLocked(this.db);
		});
	}
}

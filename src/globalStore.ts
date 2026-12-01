// Tracker-global key/value store. SQLite keeps .tasks/tracker.db.

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { closeLocked, openLocked, vacuumInto } from "./dblock.ts";
import type { GateSlotTurnOpen } from "./gateSlot.ts";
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

/** The gate slot lives in one single row of gate_slots (OTTR-1387,
 * docs/specs/full-suite-slot.md); its waiters share that slot id. */
const GATE_SLOT_ID = "host";

/** The gate slot tables in the fresh global DDL. Timestamps are INTEGER epoch ms,
 * turns are INTEGER ids. CREATE TABLE IF NOT EXISTS never updates a live database,
 * so the ordered convergence check in open() re-creates each absent table (the
 * same missing-table pattern the project store runs). The global store keeps no
 * schema version; that mechanism stays untouched. */
const GATE_SLOT_TABLES: readonly (readonly [string, string])[] = [
	[
		"gate_slots",
		`CREATE TABLE IF NOT EXISTS gate_slots (
			id TEXT PRIMARY KEY,
			holder_project TEXT,
			holder_task TEXT,
			holder_turn INTEGER,
			holder_class TEXT,
			acquired_at INTEGER,
			updated_at INTEGER NOT NULL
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
];

const HOLDER_UPSERT_SQL = `INSERT INTO gate_slots
	(id, holder_project, holder_task, holder_turn, holder_class, acquired_at, updated_at)
	VALUES (?, ?, ?, ?, ?, ?, ?)
	ON CONFLICT(id) DO UPDATE SET
		holder_project = excluded.holder_project,
		holder_task = excluded.holder_task,
		holder_turn = excluded.holder_turn,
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
			// The gate slot tables (OTTR-1387): fresh databases get them with kv,
			// older tracker.db files converge here — the ordered existence check
			// creates each absent table (the project store's missing-table pattern;
			// CREATE TABLE IF NOT EXISTS alone never updates a live database).
			for (const [table, ddl] of GATE_SLOT_TABLES) {
				const existing = await db
					.query<{ name: string }, [string]>(
						"SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
					)
					.get(table);
				if (existing === null) await db.exec(ddl);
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

	async update<T>(key: string, modify: (current: T | null) => T): Promise<T> {
		return this.transaction(async () => {
			const next = modify(await this.get<T>(key));
			await this.set(key, next);
			return next;
		});
	}

	/** The holder row of the one gate slot, or null when the slot is free. */
	private async gateSlotHolder(): Promise<GateSlotHolder | null> {
		const row = await this.db
			.query<GateSlotHolderRow, [string]>(
				"SELECT holder_project, holder_task, holder_turn, holder_class, acquired_at FROM gate_slots WHERE id = ?",
			)
			.get(GATE_SLOT_ID);
		return row === null ? null : toGateSlotHolder(row);
	}

	/** Upserts one waiter row, keeping the oldest requestedAt (the restarted
	 * card's place) while the re-request refreshes the row's turn id: the turn
	 * always names the card's live turn, so the release's liveness gate reads a
	 * fresh id (OTTR-1387). The poll upsert clears a stale claim; the queue
	 * stamp leaves a claim alone, because a claimed head's first acquire grants
	 * through it. */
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
				turn = excluded.turn${g.mode === "poll" ? ",\n\t\t\t\tclaimed_at = NULL" : ""}`,
			[GATE_SLOT_ID, g.project, g.task, g.turn, g.class, g.mode, g.now],
		);
	}

	/** The gate slot state for logs and the card drawer (OTTR-1387): the single
	 * holder row, plus every waiter in first-requested order (ties break by task). */
	async gateSlotView(): Promise<GateSlotView> {
		return this.queue.run(async () => {
			const holder = await this.gateSlotHolder();
			const queue = (
				await this.db
					.query<GateSlotQueueDbRow, [string]>(
						"SELECT slot_id, project, task_id, turn, class, mode, requested_at, claimed_at FROM gate_slot_queue WHERE slot_id = ? ORDER BY requested_at, task_id",
					)
					.all(GATE_SLOT_ID)
			).map(toGateSlotQueueRow);
			return { holder, queue };
		});
	}

	/** One transaction: the holder's own (project, task, turn) re-acquires
	 * idempotently — turn ids are per-project autoincrements, so the turn number
	 * alone never identifies the holder across projects; a free slot grants when
	 * no waiter waits or the requester is the claimed queue head (this closes
	 * the jump-in window between a release and the restarted card's first
	 * acquire); everything else upserts a poll waiter and answers queued. The
	 * position counts the holder as first place, then the queue's
	 * (requestedAt, task) order, so the first waiter of a held slot reads
	 * position 2. */
	async gateSlotAcquire(g: {
		project: string;
		task: string;
		turn: number;
		class: GateSlotClass;
		now: number;
	}): Promise<{ status: "granted" } | { status: "queued"; position: number }> {
		return this.transaction(async () => {
			const holder = await this.gateSlotHolder();
			if (
				holder !== null &&
				holder.project === g.project &&
				holder.task === g.task &&
				holder.turn === g.turn
			)
				return { status: "granted" };
			const head = await this.db
				.query<
					Pick<GateSlotQueueDbRow, "project" | "task_id" | "claimed_at">,
					[string]
				>(QUEUE_HEAD_SQL)
				.get(GATE_SLOT_ID);
			const ownClaimedHead =
				head !== null &&
				head.project === g.project &&
				head.task_id === g.task &&
				head.claimed_at !== null;
			if (holder === null && (head === null || ownClaimedHead)) {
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
			await this.upsertGateSlotWaiter({ ...g, mode: "poll" });
			const own = await this.db
				.query<{ requested_at: number }, [string, string, string]>(
					"SELECT requested_at FROM gate_slot_queue WHERE slot_id = ? AND project = ? AND task_id = ?",
				)
				.get(GATE_SLOT_ID, g.project, g.task);
			// The upsert keeps the oldest requestedAt; the fallback is unreachable
			// inside this transaction but keeps the ranking defined.
			const requestedAt = own === null ? g.now : own.requested_at;
			const ahead = await this.db
				.query<{ n: number }, [string, number, number, string]>(
					"SELECT COUNT(*) AS n FROM gate_slot_queue WHERE slot_id = ? AND (requested_at < ? OR (requested_at = ? AND task_id < ?))",
				)
				.get(GATE_SLOT_ID, requestedAt, requestedAt, g.task);
			return {
				status: "queued",
				position: Number(ahead?.n ?? 0) + (holder === null ? 1 : 2),
			};
		});
	}

	/** Stamps the board-queue hold's waiter row (mode "queue"), keeping the
	 * oldest requestedAt (the card's place) while the stamp refreshes the row's
	 * turn id to the stamping card's live turn. Idempotent; never grants. */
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

	/** One transaction: frees the slot when the caller's (project, task) is the
	 * holder, then takes the queue head — a live poll waiter's row becomes the
	 * new holder; a dead poll waiter (its turn is no longer open, `isTurnOpen`
	 * says false) has its row deleted and the next head is tried, so an ENDED
	 * waiter never takes the slot; a board-queue waiter keeps its row with a
	 * claim stamp so the scheduler can start it (its first acquire then grants;
	 * no liveness gate — the scheduler start and the restarted card's own
	 * acquire handle it); no waiter leaves the slot free. Every dead-head skip
	 * deletes one row, so the skip loop is bounded by the queue length. A
	 * non-holder release changes nothing. */
	async gateSlotReleaseForTask(
		project: string,
		task: string,
		now: number,
		isTurnOpen: GateSlotTurnOpen,
	): Promise<{
		freed: boolean;
		nextQueue: { project: string; task: string } | null;
	}> {
		return this.transaction(async () => {
			const holder = await this.gateSlotHolder();
			if (holder === null || holder.project !== project || holder.task !== task)
				return { freed: false, nextQueue: null };
			await this.db.run("DELETE FROM gate_slots WHERE id = ?", [GATE_SLOT_ID]);
			let head = await this.db
				.query<GateSlotQueueDbRow, [string]>(QUEUE_HEAD_SQL)
				.get(GATE_SLOT_ID);
			while (
				head !== null &&
				head.mode === "poll" &&
				!(await isTurnOpen(head.project, head.task_id, head.turn))
			) {
				await this.db.run(
					"DELETE FROM gate_slot_queue WHERE slot_id = ? AND project = ? AND task_id = ?",
					[GATE_SLOT_ID, head.project, head.task_id],
				);
				head = await this.db
					.query<GateSlotQueueDbRow, [string]>(QUEUE_HEAD_SQL)
					.get(GATE_SLOT_ID);
			}
			if (head === null) return { freed: true, nextQueue: null };
			if (head.mode === "queue") {
				await this.db.run(
					"UPDATE gate_slot_queue SET claimed_at = ? WHERE slot_id = ? AND project = ? AND task_id = ?",
					[now, GATE_SLOT_ID, head.project, head.task_id],
				);
				return {
					freed: true,
					nextQueue: { project: head.project, task: head.task_id },
				};
			}
			await this.db.run(
				"DELETE FROM gate_slot_queue WHERE slot_id = ? AND project = ? AND task_id = ?",
				[GATE_SLOT_ID, head.project, head.task_id],
			);
			await this.db.run(HOLDER_UPSERT_SQL, [
				GATE_SLOT_ID,
				head.project,
				head.task_id,
				head.turn,
				head.class,
				now,
				now,
			]);
			return { freed: true, nextQueue: null };
		});
	}

	/** Clears claims older than maxAgeMs and returns the affected
	 * "project/task" pairs: a claimed head whose card never started stops
	 * blocking the grant path (OTTR-1387's stale-claim reap). */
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
	 * waits for the slot again). The holder row is the turn settle's business. */
	async gateSlotDropTask(project: string, task: string): Promise<void> {
		return this.transaction(async () => {
			await this.db.run(
				"DELETE FROM gate_slot_queue WHERE slot_id = ? AND project = ? AND task_id = ?",
				[GATE_SLOT_ID, project, task],
			);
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

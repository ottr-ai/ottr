// Tracker-global key/value store. SQLite keeps .tasks/tracker.db.

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { closeLocked, openLocked, vacuumInto } from "./dblock.ts";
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

	/** The gate slot state for logs and the card drawer (OTTR-1387): the single
	 * holder row, plus every waiter in first-requested order (ties break by task).
	 * One transaction over the global database only (no cross-store awaits — see
	 * gateSlotRelease). */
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
					Pick<GateSlotQueueDbRow, "project" | "task_id" | "turn">,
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
			if (holder === null && (head === null || (ownHead && !staleHead))) {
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
			const holder = await this.gateSlotHolder();
			if (
				holder === null ||
				holder.project !== project ||
				holder.task !== task ||
				holder.turn !== turn
			)
				return { freed: false };
			await this.db.run("DELETE FROM gate_slots WHERE id = ?", [GATE_SLOT_ID]);
			return { freed: true };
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
			const holder = await this.gateSlotHolder();
			if (holder === null || holder.project !== project || holder.task !== task)
				return { freed: false };
			await this.db.run("DELETE FROM gate_slots WHERE id = ?", [GATE_SLOT_ID]);
			return { freed: true };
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
			const holder = await this.gateSlotHolder();
			let droppedRows = 0;
			let freedHolder = false;
			for (const entry of dead) {
				if (entry.mode === "holder") {
					// The holder entry frees on the exact triple, which the holder
					// row itself proves — no waiter row to re-read.
					if (
						holder !== null &&
						holder.project === entry.project &&
						holder.task === entry.task &&
						holder.turn === entry.turn
					) {
						await this.db.run("DELETE FROM gate_slots WHERE id = ?", [
							GATE_SLOT_ID,
						]);
						freedHolder = true;
					}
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
				if (
					!freedHolder &&
					holder !== null &&
					holder.project === entry.project &&
					holder.task === entry.task &&
					holder.turn === entry.turn
				) {
					await this.db.run("DELETE FROM gate_slots WHERE id = ?", [
						GATE_SLOT_ID,
					]);
					freedHolder = true;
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

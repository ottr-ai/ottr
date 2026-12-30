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

/** The gate slot lives in rows of gate_slots, one row per holder since
 * OTTR-1552 (docs/specs/full-suite-slot.md "Second suite slot setting"); its
 * waiters share the family id. */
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

	/** Every active holder row, oldest first (OTTR-1552: one row per holder).
	 * Empty when the gate is free. Part of the gate-slot store surface
	 * (GateSlotGlobalStore), so the service layer and the routes read it too. */
	async gateSlotHolderRows(): Promise<GateSlotHolder[]> {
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
		await this.set("gate.suiteSlots", value);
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
			const holders = await this.gateSlotHolderRows();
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
	}): Promise<{ status: "granted" } | { status: "queued"; position: number }> {
		return this.transaction(async () => {
			// A same-card row naming a LOWER turn is a stale predecessor (the
			// replacement started after the old turn ended): the working set drops
			// it, and a grant displaces it below, so one card never holds two
			// turns (OTTR-1552 send-back 2: both turns can pass their liveness
			// checks before either holds, and old-commits-first must not leave
			// two rows for the card).
			const held = await this.gateSlotHolderRows();
			const holders = held.filter(
				(h) =>
					!(h.project === g.project && h.task === g.task && h.turn < g.turn),
			);
			const heldCount = holders.length;
			// True when the filter dropped a same-card lower-turn row: the
			// requester is the card's live replacement taking over its own dead
			// predecessor's hold. The grant below then bypasses the head rule —
			// the card already holds through the predecessor, so the grant passes
			// no waiter (the waiters' ranks stay exactly where they were).
			const displaced = held.length !== holders.length;
			const ownIndex = holders.findIndex(
				(h) =>
					h.project === g.project && h.task === g.task && h.turn === g.turn,
			);
			const own = ownIndex === -1 ? undefined : holders[ownIndex];
			// The holder's own (project, task, turn) re-acquires idempotently —
			// turn ids are per-project autoincrements, so the turn number alone
			// never identifies the holder across projects.
			if (own !== undefined && own.class === g.class)
				return { status: "granted" };
			if (own !== undefined && own.class === "mutation") {
				// A mutation run's exclusive reservation never downgrades to suite
				// (OTTR-1552 send-back 2): swapping the row would let another
				// suite start beside the still-running exclusive gate. The suite
				// request queues without a waiter row — the row would be a
				// phantom second wait of the holding turn and would block the
				// queue after the release. The tool releases the held row before
				// it re-acquires the other class; its own poll loop drives the
				// wait meanwhile.
				return { status: "queued", position: heldCount + 1 };
			}
			// Stale-turn guard (OTTR-1414 guard class): a holder row of the same
			// card naming a HIGHER turn is the card's live replacement. An old
			// acquire that resumes after its replacement took a slot must never
			// widen the gate with a dead turn's row — the stale-head guard below
			// covers the queue row; this covers the holder.
			const superseded = holders.some(
				(h) => h.project === g.project && h.task === g.task && h.turn > g.turn,
			);
			// A different-class re-acquire never drops the held row here: the row
			// switches only inside the grant branch, so a queued answer keeps the
			// turn's reservation and the old class keeps ruling eligibility (a
			// queued switch must not free the mutation's exclusive gate or spend a
			// suite unit the turn does not own). `switched` is now the suite
			// holder's mutation upgrade only: the downgrade branch above already
			// returned.
			const switched = own !== undefined;
			const future = switched ? holders.toSpliced(ownIndex, 1) : holders;
			const capacity = await this.gateSlotCapacity();
			const mutationActive = future.some((h) => h.class === "mutation");
			const suiteActive = future.filter((h) => h.class === "suite").length;
			// OTTR-1552 eligibility: a mutation grants only into a fully free
			// gate (a mutation run never shares it), a suite grants into a free
			// suite unit beside suites and never beside a mutation.
			const eligible =
				g.class === "mutation"
					? future.length === 0
					: !mutationActive && suiteActive < capacity;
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
			// A gate grants when the class fits and no waiter waits or the
			// requester's own row is the current head, any mode, claimed or not
			// (a claim only marks the scheduler's hand-off; it never gates the
			// grant, so an expired claim cannot stall the head). Nothing passes
			// an ungranted mutation row: a suite whose head row belongs to
			// another card waits.
			if (
				!superseded &&
				eligible &&
				(displaced || head === null || (ownHead && !staleHead))
			) {
				if (switched) {
					// The class switch commits only with the grant: one atomic swap
					// of the turn's own row, so one turn never holds two classes.
					await this.db.run(
						"DELETE FROM gate_slots WHERE id = ? AND holder_project = ? AND holder_task = ? AND holder_turn = ?",
						[GATE_SLOT_ID, g.project, g.task, g.turn],
					);
				}
				// Displace stale predecessor rows of the same card (the working set
				// above): the grant commits with exactly one row for this card.
				await this.db.run(
					"DELETE FROM gate_slots WHERE id = ? AND holder_project = ? AND holder_task = ? AND holder_turn < ?",
					[GATE_SLOT_ID, g.project, g.task, g.turn],
				);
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
			// A holding turn's queued different-class wait never persists a
			// waiter row (the phantom would block the queue after the release);
			// its poll loop drives the wait, and the board-queue fallback stamps
			// the persistent row only when the tool parks.
			if (switched) return { status: "queued", position: heldCount + 1 };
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
			const holders = await this.gateSlotHolderRows();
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
				const holders = await this.gateSlotHolderRows();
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

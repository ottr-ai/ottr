// The host gate slot's service layer (docs/specs/full-suite-slot.md, "Identity,
// liveness, and sweeps"): every read sweeps entries whose run is not live, and
// the queue advances one card per freed slot. Liveness resolves OUTSIDE every
// global-store transaction — the store's transactions never await another
// store. The routes live in src/app.ts, the settle callers in src/turn.ts, the
// store methods in GlobalStore (src/globalStore.ts).

import { personMessage } from "./scheduler.ts";
import type { Task } from "./types.ts";

export const GATE_SLOT_WAIT = "GATE_SLOT_WAIT";

export type GateSlotClass = "suite" | "mutation";

export interface GateSlotHolder {
	project: string;
	task: string;
	turn: number;
	class: GateSlotClass;
	acquiredAt: number;
}

export interface GateSlotQueueRow {
	slotId: string;
	project: string;
	task: string;
	turn: number;
	class: GateSlotClass;
	mode: "poll" | "queue";
	requestedAt: number;
	claimedAt: number | null;
}

export interface GateSlotView {
	holder: GateSlotHolder | null;
	queue: GateSlotQueueRow[];
}

/** One acquire/stamp request the routes build from the run-token grant. */
interface GateSlotRequest {
	project: string;
	task: string;
	turn: number;
	class: GateSlotClass;
	now: number;
}

export type GateSlotAcquireResult =
	| { status: "granted" }
	| { status: "queued"; position: number }
	| { status: "refused"; reason: string };

/** The refusal text for a suite holder's mutation re-request (OTTR-1699
 * operator decision): the store writes nothing; the route answers 409 with
 * it and the tool shows it like every other acquire error. */
export const GATE_SLOT_SUITE_HELD =
	"this turn holds a suite slot: call gate_slot release first, then acquire the class mutation";

/** The acquire route's answer: a queued answer also carries the drain estimate
 * the tool's early park reads (OTTR-1494). The estimate is one ordered
 * simulation, so every mix of classes ahead gets one and the field is always
 * present on a queued answer (OTTR-1699 operator decision). */
export type GateSlotAcquireAnswer =
	| { status: "granted" }
	| { status: "queued"; position: number; drainEstimateMs: number };

/** The drain estimate's constants (OTTR-1494). The tool parks early when the
 * simulated estimate exceeds its remaining budget: a full suite runs about
 * 12 min and a mutation run up to hours, so 600 s per gate is a safe floor,
 * and each mean covers the last GATE_DURATION_WINDOW releases of its class. */
export const GATE_DRAIN_FLOOR_MS = 600_000;
const GATE_DURATION_WINDOW = 10;

/** Recent completed-gate durations per class, kept in memory per global store:
 * the app's routes and the turn settle build separate GateSlotOps over the same
 * store, so the store instance is the shared key. A board restart empties it
 * and the estimate falls back to the floor. */
const recentGateMs = new WeakMap<
	GateSlotGlobalStore,
	Record<GateSlotClass, number[]>
>();

function recordGateDuration(
	global: GateSlotGlobalStore,
	cls: GateSlotClass,
	ms: number,
): void {
	let byClass = recentGateMs.get(global);
	if (byClass === undefined) {
		byClass = { suite: [], mutation: [] };
		recentGateMs.set(global, byClass);
	}
	const list = byClass[cls];
	list.push(Math.max(0, ms));
	if (list.length > GATE_DURATION_WINDOW) list.shift();
}

/** The estimated wait until the waiter can start (OTTR-1494), one small
 * simulation over the ordered work ahead (OTTR-1699 operator decision):
 * `ahead` carries the holders' classes and the queue rows before the waiter
 * in their order. Every unit keeps one end time, all starting at 0; a suite
 * entry takes the unit that is free first and adds the suite mean; a
 * mutation entry starts when all units are free, and all units end together
 * after the mutation mean. A waiting suite reads the smallest end time, a
 * waiting mutation the largest — every mix gets an estimate, at one unit
 * too. Each mean is the class's recent mean floored per gate; only finished
 * gates count, and the holder's elapsed time never enters. */
export function gateDrainEstimateMs(
	global: GateSlotGlobalStore,
	cls: GateSlotClass,
	ahead: GateSlotClass[],
	units: number,
): number {
	const perGate = (c: GateSlotClass): number => {
		const list = recentGateMs.get(global)?.[c] ?? [];
		const mean =
			list.length === 0 ? 0 : list.reduce((a, b) => a + b, 0) / list.length;
		return Math.max(mean, GATE_DRAIN_FLOOR_MS);
	};
	const unitEnds = new Array<number>(Math.max(1, units)).fill(0);
	for (const entry of ahead) {
		if (entry === "mutation") {
			const start = Math.max(...unitEnds);
			unitEnds.fill(start + perGate("mutation"));
		} else {
			const first = unitEnds.indexOf(Math.min(...unitEnds));
			unitEnds[first]! += perGate("suite");
		}
	}
	return cls === "mutation" ? Math.max(...unitEnds) : Math.min(...unitEnds);
}

/** The route's answer for one acquire result: a queued result gains the drain
 * estimate of its class over the ordered work ahead and the unit count. The
 * route calls it only for a queued result — a granted one answers bare, a
 * refused one maps to a 409 before this runs. */
export function withDrainEstimate(
	global: GateSlotGlobalStore,
	cls: GateSlotClass,
	res: GateSlotAcquireResult & { status: "queued" },
	opts: { units: number; ahead: GateSlotClass[] },
): GateSlotAcquireAnswer {
	return {
		...res,
		drainEstimateMs: gateDrainEstimateMs(global, cls, opts.ahead, opts.units),
	};
}

/** The stale pass's live-wait bound (OTTR-1448): the tracker extension's default
 * acquire budget (2400 s, extension/tracker.ts gateSlotAcquireArgs) plus one
 * long-poll step (240 s, waitSeconds) — the loop's own overshoot before it stamps
 * the board-queue hold and ends the turn. A poll reservation older than this names
 * a turn that overstayed its own bound, so the stale pass reads it as an expired
 * wait, never as a live one. */
export const GATE_WAIT_BOUND_MS = 2_640_000;

/** The one live, bounded host gate-slot wait a running card can sit in
 * (OTTR-1448): the card's unclaimed poll reservation, naming this project, this
 * card and the card's current open turn, requested inside GATE_WAIT_BOUND_MS.
 * Everything else refuses: a granted slot holds no queue row and must never read
 * as a wait (a real stall after the grant still asks); a queue-mode row names a
 * budget the turn already spent; an older turn names a superseded reservation; a
 * row of another card — same task id, other project included — is not this card's
 * wait; a row past the bound is an expired wait. Pure. */
export function liveGateWaitRow(input: {
	view: GateSlotView | null;
	project: string;
	task: string;
	openTurn: number;
	now: number;
}): GateSlotQueueRow | null {
	const { view } = input;
	if (view === null) return null;
	const row = view.queue.find(
		(r) => r.project === input.project && r.task === input.task,
	);
	if (row === undefined) return null;
	if (row.turn !== input.openTurn) return null;
	if (row.mode !== "poll") return null;
	if (input.now - row.requestedAt >= GATE_WAIT_BOUND_MS) return null;
	return row;
}

/** One entry whose run is not live: the sweep names it by the exact
 * (project, task, turn) identity, with the entry's kind for the liveness
 * rule. A holder or poll entry is live while its turn is the task's open
 * turn; a queue entry is an INTENTIONAL wait without a turn (the card ended
 * its turn into the board queue), so it is live while its card is queued and
 * uncancelled — mode-blind turn liveness would delete a waiting card's
 * reservation (the board-queue-liveness blocker). */
interface GateSlotDead {
	project: string;
	task: string;
	turn: number;
	mode: "poll" | "queue" | "holder";
}

/** The gate-slot surface of the global store (GlobalStore satisfies it). Every
 * method is one small transaction over the global database alone: none takes a
 * callback, none awaits another store, and none promotes a waiter — this
 * service layer owns liveness and the queue advance, outside the transactions. */
export interface GateSlotGlobalStore {
	gateSlotView(): Promise<GateSlotView>;
	/** Every active holder row, oldest first (OTTR-1552: one row per holder). */
	gateSlotHolderRows(): Promise<GateSlotHolder[]>;
	/** The suite-slot capacity setting (kv `gate.suiteSlots`, default 1). */
	gateSlotSuiteSlots(): Promise<number>;
	/** Stores the suite-slot capacity setting (clamped like the read path). */
	gateSlotSetSuiteSlots(n: number): Promise<void>;
	/** The view, the holder rows, and the capacity at one instant: readers that
	 * need them together take this, never three separate calls. */
	gateSlotFullState(): Promise<{
		view: GateSlotView;
		holders: GateSlotHolder[];
		suiteSlots: number;
	}>;
	gateSlotAcquire(g: GateSlotRequest): Promise<GateSlotAcquireResult>;
	gateSlotQueueStamp(g: GateSlotRequest): Promise<void>;
	gateSlotRelease(
		project: string,
		task: string,
		turn: number,
		now: number,
	): Promise<{ freed: boolean }>;
	/** Deletes the caller's own waiter row by its exact (project, task, turn),
	 * any mode; a higher-turn replacement's row and the holder row stay. */
	gateSlotLeaveQueue(g: {
		project: string;
		task: string;
		turn: number;
	}): Promise<{ left: boolean }>;
	gateSlotReleaseHolderOfTask(
		project: string,
		task: string,
		now: number,
	): Promise<{ freed: boolean }>;
	gateSlotClaimHead(
		project: string,
		task: string,
		now: number,
		opts?: { expectClass?: GateSlotClass },
	): Promise<{ claimed: boolean }>;
	gateSlotSweep(
		dead: readonly GateSlotDead[],
	): Promise<{ droppedRows: number; freedHolder: boolean }>;
	gateSlotClaimExpire(now: number, maxAgeMs: number): Promise<string[]>;
	gateSlotDropTask(project: string, task: string): Promise<void>;
}

/** The slice of the app the helpers act through: the global store, a per-project
 * task store lookup, the scheduler kick, and the clock/log seams for tests. */
export interface GateSlotOps {
	global: GateSlotGlobalStore;
	storeFor: (project: string) =>
		| {
				updateTask(
					id: string,
					patch: Record<string, unknown>,
				): Promise<unknown>;
				getTask(
					id: string,
				): Promise<Pick<
					Task,
					| "id"
					| "state"
					| "cancelledAt"
					| "pendingBy"
					| "pendingPrompt"
					| "pendingImages"
				> | null>;
				listTurns(
					taskId: string,
				): Promise<{ id: number; endedAt: number | null }[]>;
		  }
		| undefined;
	schedule: () => void;
	now?: () => number;
	log?: (line: string) => void;
}

/** The board-queue hold's TTL: the tick re-stamps it while the unclaimed row exists. */
const HOLD_TTL_MS = 10_000;

function msgOf(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

function isQueued(t: { state: string; cancelledAt: number | null }): boolean {
	// The scheduler's own rule (store.ts pickRunnable): a cancelled card never counts
	// as queued even while its state column still says so.
	return t.state === "queued" && t.cancelledAt === null;
}

const entryKey = (e: GateSlotDead): string =>
	`${e.project} ${e.task} ${e.turn}`;

/**
 * Resolves liveness for entries in batches per (project, task), memoized:
 * one listTurns read per group for holder and poll entries (live when the
 * task's open turn row id equals the entry's turn), one getTask read per
 * group for queue entries (live while the card is queued and uncancelled —
 * an intentional board-queue wait has no live turn by design). The resolver
 * is THREE-VALUED: live, dead, or unknown — a missing store is a definite
 * negative (no store, no live run), but a READ FAULT is unknown, and unknown
 * entries are preserved untouched: sweeping on a fault freed live holders
 * (the fail-open-liveness blocker). Never throws: a fault logs through
 * ops.log and preserves.
 */
async function deadEntries(
	ops: GateSlotOps,
	entries: readonly GateSlotDead[],
): Promise<GateSlotDead[]> {
	const openTurnOf = new Map<string, Promise<number | null | undefined>>();
	const resolveOpen = (
		project: string,
		task: string,
	): Promise<number | null | undefined> => {
		const key = `${project} ${task}`;
		const hit = openTurnOf.get(key);
		if (hit !== undefined) return hit;
		const read = (async (): Promise<number | null | undefined> => {
			try {
				const store = ops.storeFor(project);
				// A missing store is a definite negative: with no project store the
				// card's run cannot be live. A READ FAULT is UNKNOWN, not dead —
				// sweeping on a fault freed live holders (the fail-open-liveness
				// blocker), so a fault resolves to undefined and the entry is
				// preserved untouched until a later read can decide.
				if (store === undefined) return null;
				const open = (await store.listTurns(task))
					.filter((x) => x.endedAt === null)
					.at(-1);
				return open?.id ?? null;
			} catch (err) {
				ops.log?.(
					`gate-slot liveness read failed for ${project}/${task}: ${msgOf(err)}`,
				);
				return undefined;
			}
		})();
		openTurnOf.set(key, read);
		return read;
	};
	const queuedOf = new Map<string, Promise<boolean | undefined>>();
	const resolveQueued = (
		project: string,
		task: string,
	): Promise<boolean | undefined> => {
		const key = `${project} ${task}`;
		const hit = queuedOf.get(key);
		if (hit !== undefined) return hit;
		const read = (async (): Promise<boolean | undefined> => {
			try {
				const store = ops.storeFor(project);
				// Same rule as resolveOpen: a missing store is a definite negative
				// (no store, no live run), a read fault is unknown.
				if (store === undefined) return false;
				const card = await store.getTask(task);
				// A claimed board-queue reservation must survive the dispatch
				// transition: the scheduler moving the card to preparing or running
				// is the claim WORKING, not the card leaving the queue. The row
				// stays until the card's own acquire refreshes it (mode poll) or a
				// terminal state or the cancel latch ends the wait.
				if (card === null || card.cancelledAt !== null) return false;
				return (
					card.state === "queued" ||
					card.state === "preparing" ||
					card.state === "running"
				);
			} catch (err) {
				ops.log?.(
					`gate-slot liveness read failed for ${project}/${task}: ${msgOf(err)}`,
				);
				return undefined;
			}
		})();
		queuedOf.set(key, read);
		return read;
	};
	const dead: GateSlotDead[] = [];
	for (const entry of entries) {
		if (entry.mode === "queue") {
			// undefined = unknown: preserve the entry untouched. Only a definite
			// negative sweeps (fail-closed liveness).
			const queued = await resolveQueued(entry.project, entry.task);
			if (queued === false) dead.push(entry);
			continue;
		}
		const open = await resolveOpen(entry.project, entry.task);
		if (open !== undefined && open !== entry.turn) dead.push(entry);
	}
	return dead;
}

/**
 * Sweeps entries whose run is not live: reads the slot, resolves liveness for
 * the holder and every waiter row, and when any entry is dead deletes the
 * waiter rows and frees a matching holder by one small global transaction of
 * pure deletes (store.gateSlotSweep). Never throws: the acquire loop calls
 * this before every attempt, so a fault must only log. Cheap when nothing is
 * dead: one view read plus liveness reads only for entries that exist.
 */
export async function sweepGateSlot(ops: GateSlotOps): Promise<void> {
	try {
		const [view, holderRows] = await Promise.all([
			ops.global.gateSlotView(),
			ops.global.gateSlotHolderRows(),
		]);
		const entries: GateSlotDead[] = [];
		for (const h of holderRows)
			entries.push({
				project: h.project,
				task: h.task,
				turn: h.turn,
				mode: "holder",
			});
		for (const row of view.queue)
			entries.push({
				project: row.project,
				task: row.task,
				turn: row.turn,
				mode: row.mode,
			});
		const dead = await deadEntries(ops, entries);
		if (dead.length === 0) return;
		const out = await ops.global.gateSlotSweep(dead);
		ops.log?.(
			`gate-slot swept ${out.droppedRows} dead row(s); holder ${out.freedHolder ? "freed" : "kept"}`,
		);
	} catch (err) {
		ops.log?.(`gate-slot sweep failed: ${msgOf(err)}`);
	}
}

/**
 * Advances the queue by one card per freed slot: reads the slot, the holder
 * rows and the suite capacity, skips while the head's class cannot start (a
 * mutation holder owns the whole gate; no free suite unit beside suites), and
 * takes the head row after liveness filtering. A queue-mode unclaimed head is
 * claimed (a global compare-and-set) and, while the card still waits as queued
 * and uncancelled, its gate-slot hold clears (the four hold fields;
 * needsReason stays) and the scheduler kick starts it. A head whose card left
 * the queued state has its row swept. A live poll head does nothing here: its
 * own next acquire grants, and the store's acquire re-checks the eligibility,
 * so the advance never over-hands. Never throws.
 */
export async function advanceGateSlotQueue(ops: GateSlotOps): Promise<void> {
	const now = ops.now ?? Date.now;
	try {
		// One atomic read: the pre-checks stay advisory either way — the claim
		// re-checks the rules at claim time, so a state change between this read
		// and the claim cannot start a card that cannot acquire.
		const {
			view,
			holders,
			suiteSlots: capacity,
		} = await ops.global.gateSlotFullState();
		// A mutation holder owns the whole gate: nobody starts beside it. A
		// suite head fits a free suite unit; the store's acquire re-checks both
		// at grant time, so a stale fit cannot double-grant.
		if (holders.some((h) => h.class === "mutation")) return;
		const suiteActive = holders.filter((h) => h.class === "suite").length;
		if (suiteActive >= capacity) return;
		const rows = view.queue.map(
			(row): GateSlotDead => ({
				project: row.project,
				task: row.task,
				turn: row.turn,
				mode: row.mode,
			}),
		);
		const dead = await deadEntries(ops, rows);
		// A queue row whose card already holds with a HIGHER turn is the stale
		// row of a replaced turn (the stale-turn guard's queue sibling): sweep it
		// here, or the guarded claim would refuse it every tick forever.
		const staleRows = view.queue
			.filter(
				(row) =>
					holders.some(
						(h) =>
							h.project === row.project &&
							h.task === row.task &&
							h.turn > row.turn,
					) &&
					!dead.some(
						(d) =>
							d.project === row.project &&
							d.task === row.task &&
							d.turn === row.turn,
					),
			)
			.map(
				(row): GateSlotDead => ({
					project: row.project,
					task: row.task,
					turn: row.turn,
					mode: row.mode,
				}),
			);
		if (staleRows.length > 0) {
			await ops.global.gateSlotSweep(staleRows);
		}
		if (dead.length > 0) {
			await ops.global.gateSlotSweep(dead);
		}
		const deadKeys = new Set([...dead, ...staleRows].map(entryKey));
		const headRow = view.queue.find((row) => !deadKeys.has(entryKey(row)));
		if (
			headRow === undefined ||
			headRow.mode !== "queue" ||
			headRow.claimedAt !== null
		)
			return;
		// Nothing passes an ungranted mutation row: a mutation head starts only
		// into a fully free gate (the store's grant rule keeps the same line).
		if (headRow.class === "mutation" && holders.length > 0) return;
		// The guarded claim re-checks capacity, head identity, the row's class,
		// and the stale-turn guard inside its own transaction (OTTR-1552
		// send-back): the pre-checks above only keep obviously dead ticks off
		// the store.
		const claimed = await ops.global.gateSlotClaimHead(
			headRow.project,
			headRow.task,
			now(),
			{ expectClass: headRow.class },
		);
		if (!claimed.claimed) return;
		const store = ops.storeFor(headRow.project);
		if (store === undefined) {
			// No store backs the head: the same "not live" rule sweeps its row.
			await ops.global.gateSlotSweep([
				{
					project: headRow.project,
					task: headRow.task,
					turn: headRow.turn,
					mode: "queue",
				},
			]);
			return;
		}
		try {
			const held = await store.getTask(headRow.task);
			// Read before the clear: the card may have ended or moved on since the
			// store picked it as the head, and then its row is swept instead. The
			// survival rule matches the sweep's queue liveness: a claimed
			// reservation survives the dispatch transition (preparing/running is
			// the claim working), and only a gone, cancelled, or terminal card
			// drops it.
			if (
				held === null ||
				held.cancelledAt !== null ||
				(held.state !== "queued" &&
					held.state !== "preparing" &&
					held.state !== "running")
			) {
				await ops.global.gateSlotSweep([
					{
						project: headRow.project,
						task: headRow.task,
						turn: headRow.turn,
						mode: "queue",
					},
				]);
				return;
			}
			// The claim transaction is the authorization (OTTR-1552 send-back 3):
			// its guarded mode verified the head identity, the row's class, the
			// stale-turn guard, and the grant rules (holders and capacity) inside
			// ONE transaction, so there is no separate fit read to race. A
			// capacity change after the claim cannot slip in either: the store's
			// gateSlotSetSuiteSlots refuses while any queue row is claimed, so
			// the claim-to-clear window has no capacity write to interleave.
			await store.updateTask(held.id, {
				holdUntil: null,
				holdKind: null,
				holdProvider: null,
				holdWindow: null,
			});
		} catch (err) {
			// The claim stands: the reap expires it and the card's own acquire
			// grants through the head rule, so a failed clear never stalls.
			ops.log?.(
				`gate-slot queue pass could not clear ${headRow.project}/${headRow.task}: ${msgOf(err)}`,
			);
		}
		ops.schedule();
		ops.log?.(`gate-slot handed to ${headRow.project}/${headRow.task}`);
	} catch (err) {
		ops.log?.(`gate-slot queue pass failed: ${msgOf(err)}`);
	}
}

/**
 * Releases the caller's slot by its exact run identity: sweeps dead entries
 * first (every service read sweeps), then frees the holder only when it
 * matches project, task AND turn, then advances the queue when the slot
 * freed. The release never promotes inside a transaction; a live poll head
 * grants through its own next acquire and a queue-mode head through the tick's
 * claim. Never throws: the settle paths call this on every turn end, so a
 * broken release must only log, never fail a settle.
 */
export async function releaseGateSlotForTask(
	ops: GateSlotOps,
	project: string,
	task: string,
	turn: number,
): Promise<{ freed: boolean }> {
	const now = ops.now ?? Date.now;
	try {
		await sweepGateSlot(ops);
		const holderRows = await ops.global.gateSlotHolderRows();
		const out = await ops.global.gateSlotRelease(project, task, turn, now());
		if (!out.freed) return { freed: false };
		// The freed holder is the row whose identity matches; its run time feeds
		// the drain estimate (OTTR-1494).
		const holder = holderRows.find(
			(h) => h.project === project && h.task === task && h.turn === turn,
		);
		if (holder !== undefined)
			recordGateDuration(ops.global, holder.class, now() - holder.acquiredAt);
		await advanceGateSlotQueue(ops);
		ops.log?.(`gate-slot released by ${project}/${task}`);
		return { freed: true };
	} catch (err) {
		ops.log?.(`gate-slot release failed for ${project}/${task}: ${msgOf(err)}`);
		return { freed: false };
	}
}

/**
 * Leaves the caller's gate-slot queue: drops the caller's own waiter row by its
 * exact (project, task, turn) identity, any mode — the open-job park refusal
 * abandons the acquire loop's poll row, and a re-checked park the stamp's
 * queue row, and either would sit at the queue head and block other turns from
 * a free slot until this turn retries or ends (OTTR-1669 send-back) — then
 * advances the queue when a row went away, so a freed head hands the slot on.
 * The holder row stays: a refusing turn never holds. Never throws.
 */
export async function leaveGateSlotQueue(
	ops: GateSlotOps,
	project: string,
	task: string,
	turn: number,
): Promise<{ left: boolean }> {
	// Request-scoped (the park refusal's cleanup), so a store failure
	// PROPAGATES: the route's api() wrapper answers an error, never the same
	// body as an absent row (OTTR-1669 send-back [hidden-cleanup-failure]).
	// The scheduled sweeps keep their own never-throw contracts.
	const out = await ops.global.gateSlotLeaveQueue({ project, task, turn });
	if (out.left) await advanceGateSlotQueue(ops);
	ops.log?.(`gate-slot queue left by ${project}/${task}`);
	return out;
}

/**
 * Cancels a card's gate-slot presence: drops its queue rows, frees its holder
 * regardless of turn (the cancellation latch blocks any replacement turn), and
 * advances the queue when the slot freed. Never throws.
 */
export async function dropGateSlotForTask(
	ops: GateSlotOps,
	project: string,
	task: string,
): Promise<void> {
	const now = ops.now ?? Date.now;
	try {
		await ops.global.gateSlotDropTask(project, task);
		const out = await ops.global.gateSlotReleaseHolderOfTask(
			project,
			task,
			now(),
		);
		if (out.freed) await advanceGateSlotQueue(ops);
	} catch (err) {
		ops.log?.(`gate-slot drop failed for ${project}/${task}: ${msgOf(err)}`);
	}
}

/**
 * Refreshes the board-queue hold of every unclaimed queue-mode waiter: the tick
 * calls this while the row exists, so the stamped hold never expires while the
 * card legitimately waits. Position is the 1-based queue rank (oldest first),
 * the same number an acquire answer would report. Per-row failures log and the
 * pass continues; the pass itself never throws.
 */
export async function stampGateSlotHolds(ops: GateSlotOps): Promise<void> {
	const now = ops.now ?? Date.now;
	try {
		// One atomic read (OTTR-1552 send-back): the queue and the holder count
		// come from the same instant, so a card that acquires between two reads
		// can never be counted once as a holder and once as a waiter.
		const { view, holders } = await ops.global.gateSlotFullState();
		const holdUntil = now() + HOLD_TTL_MS;
		// The store's acquire numbering (globalStore.ts gateSlotAcquire): every
		// holder counts as a place, so a row's position is its rank among the
		// rows plus the holder count (OTTR-1552: one row per holder).
		const heldOffset = holders.length;
		let rank = 0;
		for (const row of view.queue) {
			rank++;
			const position = rank + heldOffset;
			if (row.mode !== "queue" || row.claimedAt !== null) continue;
			const store = ops.storeFor(row.project);
			if (store === undefined) continue;
			try {
				const held = await store.getTask(row.task);
				if (held === null || !isQueued(held)) continue;
				// A message of a person ends the wait, for example "do not wait for the slot":
				// the agent reads it now, and asks again when it still needs the slot.
				if (personMessage(held)) {
					await ops.global.gateSlotSweep([
						{
							project: row.project,
							task: row.task,
							turn: row.turn,
							mode: "queue",
						},
					]);
					await store.updateTask(held.id, {
						holdKind: null,
						holdUntil: null,
						holdSetAt: null,
					});
					continue;
				}
				await store.updateTask(held.id, {
					holdKind: "gate-slot",
					holdUntil,
					needsReason: `waiting for the host gate slot (position ${position})`,
				});
			} catch (err) {
				ops.log?.(
					`gate-slot stamp failed for ${row.project}/${row.task}: ${msgOf(err)}`,
				);
			}
		}
	} catch (err) {
		ops.log?.(`gate-slot stamp pass failed: ${msgOf(err)}`);
	}
}

/**
 * Unclaims queue rows whose claim is stale (a claimed card that never started).
 * The next stamp pass re-stamps their hold and the queue pass re-claims them or
 * the restarted card's own acquire grants; neither path can stall. Never throws.
 */
export async function reapGateSlotClaims(
	ops: GateSlotOps,
	maxAgeMs = 600_000,
): Promise<void> {
	const now = ops.now ?? Date.now;
	try {
		const expired = await ops.global.gateSlotClaimExpire(now(), maxAgeMs);
		for (const pair of expired)
			ops.log?.(
				`gate-slot claim expired for ${pair}; the stamp pass renews the hold`,
			);
	} catch (err) {
		ops.log?.(`gate-slot claim reap failed: ${msgOf(err)}`);
	}
}

const sleep = (ms: number): Promise<void> => {
	const { promise, resolve } = Promise.withResolvers<void>();
	setTimeout(resolve, ms);
	return promise;
};

/** Whether the acquire loop's caller turn is no longer the task's open turn
 * (the stale-run-queue-overwrite fail-safe, OTTR-1414): the routes check
 * liveness once, before the loop starts, and a turn that ends mid-wait must
 * not keep acquiring — its next attempt rewrites a replacement's queue row
 * under the dead turn. True = stale (stop); false = live; undefined = read
 * fault, where the loop keeps polling and the store's turn guard stays the
 * fail-safe. */
async function callerTurnEnded(
	ops: GateSlotOps,
	g: { project: string; task: string; turn: number },
): Promise<boolean | undefined> {
	try {
		const store = ops.storeFor(g.project);
		// A missing store is a definite negative: with no project store the
		// caller's run cannot be live (the same rule as the sweep's resolver).
		if (store === undefined) return true;
		const open = (await store.listTurns(g.task))
			.filter((x) => x.endedAt === null)
			.at(-1);
		return open?.id !== g.turn;
	} catch (err) {
		ops.log?.(
			`gate-slot caller liveness read failed for ${g.project}/${g.task}: ${msgOf(err)}`,
		);
		return undefined;
	}
}

/**
 * The acquire route's loop: the first attempt writes the waiter row (a client
 * that dies mid-wait keeps its place), then the caller polls until it grants or
 * the wait budget ends. Every attempt sweeps first, so a dead holder frees and
 * a dead waiter's row drops before the grant check, and every attempt re-checks
 * the caller's liveness (OTTR-1414): once the caller's turn is no longer the
 * card's open turn the loop returns without acquiring again — a stale answer
 * becomes a no-op instead of a destroy. `pause` is the poll-interval seam;
 * tests pass a tiny one.
 */
export async function acquireGateSlot(
	ops: GateSlotOps,
	g: { project: string; task: string; turn: number; class: GateSlotClass },
	waitMs: number,
	pause: (ms: number) => Promise<void> = sleep,
): Promise<GateSlotAcquireResult> {
	const now = ops.now ?? Date.now;
	const deadline = now() + Math.max(0, waitMs);
	// A caller that is stale before its first attempt answers this shape; its
	// run is over, so the position is cosmetic.
	let res: GateSlotAcquireResult = { status: "queued", position: 1 };
	for (;;) {
		if ((await callerTurnEnded(ops, g)) === true) return res;
		await sweepGateSlot(ops);
		res = await ops.global.gateSlotAcquire({ ...g, now: now() });
		// A refusal (OTTR-1699 operator decision) returns at once: polling
		// would repeat it, and the wait budget must not spend on an answer the
		// caller must act on.
		if (res.status !== "queued") {
			return res;
		}
		if (now() >= deadline) return res;
		await pause(500);
	}
}

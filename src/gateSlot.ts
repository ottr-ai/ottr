// The host gate slot's turn-side helpers (docs/specs/full-suite-slot.md): the
// release, the board-queue hold stamps, and the stale-claim reap. The routes
// live in src/app.ts, the store methods in GlobalStore (src/globalStore.ts).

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
export interface GateSlotRequest {
	project: string;
	task: string;
	turn: number;
	class: GateSlotClass;
	now: number;
}

export type GateSlotAcquireResult =
	| { status: "granted" }
	| { status: "queued"; position: number };

/** Turn liveness the release checks before it promotes a poll waiter: true when
 * the named turn is still the task's latest open turn. */
export type GateSlotTurnOpen = (
	project: string,
	task: string,
	turn: number,
) => Promise<boolean>;

/** The gate-slot surface of the global store (GlobalStore satisfies it). */
export interface GateSlotGlobalStore {
	gateSlotView(): Promise<GateSlotView>;
	gateSlotAcquire(g: GateSlotRequest): Promise<GateSlotAcquireResult>;
	gateSlotQueueStamp(g: GateSlotRequest): Promise<void>;
	gateSlotReleaseForTask(
		project: string,
		task: string,
		now: number,
		isTurnOpen: GateSlotTurnOpen,
	): Promise<{
		freed: boolean;
		nextQueue: { project: string; task: string } | null;
	}>;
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
				getTask(id: string): Promise<{
					id: string;
					state: string;
					cancelledAt: number | null;
				} | null>;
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

/**
 * Releases the caller's slot and hands it to the head waiter. The release
 * confirms a poll head's liveness through the project store first: a waiter
 * whose turn is not the task's latest open turn has its row deleted and the
 * next head is tried (an ENDED turn never settles, so promoting it would leak
 * the slot). A missing store or a store fault counts as not-open; the skipped
 * card self-heals (its settle left it queued with no hold, so the scheduler
 * starts it fresh and its re-acquire re-inserts the row with its place). When
 * the head is a board-queue card, its gate-slot hold clears here (only while
 * the card still waits as queued) and the scheduler kick starts it. Never
 * throws: the settle paths call this on every turn end, so a broken release
 * must only log, never fail a settle.
 */
export async function releaseGateSlotForTask(
	ops: GateSlotOps,
	project: string,
	task: string,
): Promise<{ freed: boolean }> {
	const now = ops.now ?? Date.now;
	// The store's liveness seam: the head poll row is only live when its turn is
	// the project store's latest open turn.
	const isTurnOpen: GateSlotTurnOpen = async (p, t, turn) => {
		const store = ops.storeFor(p);
		if (store === undefined) return false;
		try {
			const open = (await store.listTurns(t))
				.filter((x) => x.endedAt === null)
				.at(-1);
			return open !== undefined && open.id === turn;
		} catch {
			return false;
		}
	};
	try {
		const out = await ops.global.gateSlotReleaseForTask(
			project,
			task,
			now(),
			isTurnOpen,
		);
		if (!out.freed) return { freed: false };
		const next = out.nextQueue;
		if (next !== null) {
			const store = ops.storeFor(next.project);
			if (store !== undefined) {
				try {
					const held = await store.getTask(next.task);
					// Read before the clear: the card may have ended or moved on since the
					// store picked it as the head, and then its current holds stay as they are.
					if (held !== null && isQueued(held))
						await store.updateTask(held.id, {
							holdUntil: null,
							holdKind: null,
							holdProvider: null,
							holdWindow: null,
						});
				} catch (err) {
					ops.log?.(
						`gate-slot release could not clear ${next.project}/${next.task}: ${msgOf(err)}`,
					);
				}
			}
		}
		ops.schedule();
		ops.log?.(
			next === null
				? `gate-slot released by ${project}/${task}`
				: `gate-slot released by ${project}/${task}; handed to ${next.project}/${next.task}`,
		);
		return { freed: true };
	} catch (err) {
		ops.log?.(`gate-slot release failed for ${project}/${task}: ${msgOf(err)}`);
		return { freed: false };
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
		const view = await ops.global.gateSlotView();
		const holdUntil = now() + HOLD_TTL_MS;
		// The store's acquire numbering (globalStore.ts gateSlotAcquire): the holder
		// counts as place 1, so a row's position is its rank among the rows plus
		// one while a holder keeps the slot.
		const heldOffset = view.holder === null ? 0 : 1;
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
 * The next stamp pass re-stamps their hold; nothing else is needed. Never throws.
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

/**
 * The acquire route's loop: the first attempt writes the waiter row (a client
 * that dies mid-wait keeps its place), then the caller polls until it grants or
 * the wait budget ends. `pause` is the poll-interval seam; tests pass a tiny one.
 */
export async function acquireGateSlot(
	ops: GateSlotOps,
	g: { project: string; task: string; turn: number; class: GateSlotClass },
	waitMs: number,
	pause: (ms: number) => Promise<void> = sleep,
): Promise<GateSlotAcquireResult> {
	const now = ops.now ?? Date.now;
	const deadline = now() + Math.max(0, waitMs);
	for (;;) {
		const res = await ops.global.gateSlotAcquire({ ...g, now: now() });
		if (res.status === "granted") return res;
		if (now() >= deadline) return res;
		await pause(500);
	}
}

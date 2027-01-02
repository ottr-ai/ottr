// The gate-slot service layer (src/gateSlot.ts) against a real GlobalStore and
// real ProjectStores, plus a fixed-seed property over random acquire/stamp/
// release interleaves (docs/specs/full-suite-slot.md, "Identity, liveness, and
// sweeps": the service layer owns liveness, outside every store transaction).

import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fc from "fast-check";
import {
	acquireGateSlot,
	advanceGateSlotQueue,
	dropGateSlotForTask,
	GATE_DRAIN_FLOOR_MS,
	GATE_SLOT_SUITE_HELD,
	GATE_SLOT_WAIT,
	GATE_WAIT_BOUND_MS,
	type GateSlotGlobalStore,
	type GateSlotOps,
	type GateSlotQueueRow,
	type GateSlotView,
	gateDrainEstimateMs,
	leaveGateSlotQueue,
	liveGateWaitRow,
	reapGateSlotClaims,
	releaseGateSlotForTask,
	stampGateSlotHolds,
	sweepGateSlot,
	withDrainEstimate,
} from "./gateSlot.ts";
import { GlobalStore } from "./globalStore.ts";
import { ProjectStore } from "./store.ts";

const root = mkdtempSync(join(tmpdir(), "gate-slot-"));
/** Every store lands here too, so a failing run still closes them in afterAll. */
const opened: Array<GlobalStore | ProjectStore> = [];
let seq = 0;

const openGlobal = async () => {
	const g = await GlobalStore.open(join(root, `g-${seq++}`));
	opened.push(g);
	return g;
};

const openProject = async (name: string) => {
	const p = await ProjectStore.open(join(root, name));
	opened.push(p);
	return p;
};

afterAll(async () => {
	for (const store of opened.splice(0)) await store.close(); // double close is a no-op
	rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

const opsFor = (
	g: GlobalStore,
	stores: Record<string, ProjectStore>,
	log: string[] = [],
	scheduleCalls: number[] = [],
	now?: () => number,
): GateSlotOps => ({
	global: g,
	storeFor: (project) => stores[project],
	schedule: () => {
		scheduleCalls.push(1);
	},
	log: (line) => {
		log.push(line);
	},
	...(now !== undefined ? { now } : {}),
});

const nap = (ms: number): Promise<void> => {
	const { promise, resolve } = Promise.withResolvers<void>();
	setTimeout(resolve, ms);
	return promise;
};

/** A global store whose every gate-slot call fails: only the catch/continue
 * behavior is under test, so nothing here touches a real db. */
const brokenGlobal = (): GateSlotGlobalStore => {
	const boom = async () => {
		throw new Error("store down");
	};
	return {
		gateSlotView: boom,
		gateSlotHolderRows: boom,
		gateSlotSuiteSlots: boom,
		gateSlotSetSuiteSlots: boom,
		gateSlotFullState: boom,
		gateSlotAcquire: boom,
		gateSlotQueueStamp: boom,
		gateSlotRelease: boom,
		gateSlotReleaseHolderOfTask: boom,
		gateSlotClaimHead: boom,
		gateSlotSweep: boom,
		gateSlotClaimExpire: boom,
		gateSlotDropTask: boom,
		gateSlotLeaveQueue: boom,
	};
};

describe("gate slot helpers", () => {
	test("GATE_SLOT_WAIT keeps the marker the classifier maps to the queued stage", () => {
		expect(GATE_SLOT_WAIT).toBe("GATE_SLOT_WAIT");
	});

	test("release claims the queue head, clears its hold, and schedules", async () => {
		const g = await openGlobal();
		const p = await openProject(`p-release-${seq}`);
		const a = await p.createTask("gate holder");
		const b = await p.createTask("gate waiter");
		// The liveness reads need real turn rows (design v2): the holder's and the
		// waiter's runs must be the live open turns their entries name.
		const aTurn = await p.startTurn(a.id, "work", "holder turn", null);
		const bTurn = await p.startTurn(b.id, "work", "waiter turn", null);
		// The card the classifier queued carries the board-queue hold and reason;
		// the holder counts as place 1, so the first waiter reads position 2.
		await p.updateTask(b.id, {
			holdKind: "gate-slot",
			holdUntil: 3_000,
			needsReason: "waiting for the host gate slot (position 2)",
		});
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: a.id,
				turn: aTurn.id,
				class: "suite",
				now: 1_000,
			}),
		).toEqual({ status: "granted" });
		await g.gateSlotQueueStamp({
			project: "proj",
			task: b.id,
			turn: bTurn.id,
			class: "mutation",
			now: 2_000,
		});
		const scheduleCalls: number[] = [];
		const log: string[] = [];
		const out = await releaseGateSlotForTask(
			opsFor(g, { proj: p }, log, scheduleCalls),
			"proj",
			a.id,
			aTurn.id,
		);
		expect(out).toEqual({ freed: true });
		expect(scheduleCalls).toHaveLength(1);
		const view = await g.gateSlotView();
		// The queue-mode head keeps its row and gains the claim; the slot itself
		// stays free until the scheduler starts the card and it acquires.
		expect(view.holder).toBeNull();
		expect(view.queue).toHaveLength(1);
		expect(view.queue[0]).toMatchObject({
			project: "proj",
			task: b.id,
			mode: "queue",
			claimedAt: expect.any(Number),
		});
		const held = await p.getTask(b.id);
		expect(held?.holdUntil).toBeNull();
		expect(held?.holdKind).toBeNull();
		expect(held?.holdProvider).toBeNull();
		expect(held?.holdWindow).toBeNull();
		// The pinned clear patch names the four hold fields only: the reason text
		// stays until the restarted card's own turn writes a new outcome.
		expect(held?.needsReason).toBe(
			"waiting for the host gate slot (position 2)",
		);
		expect(log.join("\n")).toContain(`handed to proj/${b.id}`);
	});

	test("release by a non-holder frees nothing and stays silent", async () => {
		const g = await openGlobal();
		const p = await openProject(`p-nonholder-${seq}`);
		const a = await p.createTask("gate holder");
		const b = await p.createTask("gate other");
		const aTurn = await p.startTurn(a.id, "work", "holder turn", null);
		await g.gateSlotAcquire({
			project: "proj",
			task: a.id,
			turn: aTurn.id,
			class: "suite",
			now: 1_000,
		});
		const scheduleCalls: number[] = [];
		const log: string[] = [];
		const out = await releaseGateSlotForTask(
			opsFor(g, { proj: p }, log, scheduleCalls),
			"proj",
			b.id,
			99,
		);
		expect(out).toEqual({ freed: false });
		expect(scheduleCalls).toHaveLength(0);
		expect(log).toHaveLength(0);
		expect((await g.gateSlotView()).holder).toMatchObject({ task: a.id });
	});

	test("the queue leave drops the caller's poll row and frees the head for the next card", async () => {
		// Blocker [abandoned-poll]: a refused park left its poll row in the
		// queue; while the row sat at the head, another card could not grant
		// into the free slot (the store waits behind any non-own head). The
		// leave drops the row and the next card's acquire grants at once.
		const g = await openGlobal();
		const p = await openProject(`p-leave-${seq}`);
		const h = await p.createTask("gate holder");
		const a = await p.createTask("refused park");
		const b = await p.createTask("next card");
		const hTurn = await p.startTurn(h.id, "work", "holder turn", null);
		const aTurn = await p.startTurn(a.id, "work", "refused turn", null);
		const bTurn = await p.startTurn(b.id, "work", "next turn", null);
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: h.id,
				turn: hTurn.id,
				class: "suite",
				now: 500,
			}),
		).toEqual({ status: "granted" });
		// The refused turn's probe writes its poll row behind the holder.
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: a.id,
				turn: aTurn.id,
				class: "suite",
				now: 1_000,
			}),
		).toEqual({ status: "queued", position: 2 });
		// The holder settles; the slot frees and the abandoned row stays (its
		// run is live, so no sweep takes it).
		await releaseGateSlotForTask(
			opsFor(g, { proj: p }),
			"proj",
			h.id,
			hTurn.id,
		);
		expect((await g.gateSlotView()).holder).toBeNull();
		// The next card cannot grant: the abandoned poll row is the head.
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: b.id,
				turn: bTurn.id,
				class: "suite",
				now: 2_000,
			}),
		).toEqual({ status: "queued", position: 2 });
		const log: string[] = [];
		expect(
			await leaveGateSlotQueue(
				opsFor(g, { proj: p }, log),
				"proj",
				a.id,
				aTurn.id,
			),
		).toEqual({ left: true });
		expect(log.join("\n")).toContain(`queue left by proj/${a.id}`);
		// The next card now grants into the free slot.
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: b.id,
				turn: bTurn.id,
				class: "suite",
				now: 3_000,
			}),
		).toEqual({ status: "granted" });
	});

	test("the queue leave drops its stamped queue row but never a replacement's row", async () => {
		// Blocker [park-race]'s cleanup shape: a park whose post-stamp re-check
		// refused leaves the stamp's queue-mode row, and the leave drops it. A
		// row naming a higher turn is the card's live replacement's (the
		// stale-turn guard) and survives a predecessor's leave.
		const g = await openGlobal();
		const p = await openProject(`p-leave-turn-${seq}`);
		const a = await p.createTask("refused park");
		const aTurn1 = await p.startTurn(a.id, "work", "parked turn", null);
		await g.gateSlotQueueStamp({
			project: "proj",
			task: a.id,
			turn: aTurn1.id,
			class: "suite",
			now: 1_000,
		});
		const log: string[] = [];
		expect(
			await leaveGateSlotQueue(
				opsFor(g, { proj: p }, log),
				"proj",
				a.id,
				aTurn1.id,
			),
		).toEqual({ left: true });
		expect((await g.gateSlotView()).queue).toHaveLength(0);
		// The replacement's row survives a predecessor's leave untouched.
		const aTurn2 = await p.startTurn(a.id, "work", "replacement turn", null);
		await g.gateSlotQueueStamp({
			project: "proj",
			task: a.id,
			turn: aTurn2.id,
			class: "suite",
			now: 2_000,
		});
		expect(
			await leaveGateSlotQueue(
				opsFor(g, { proj: p }, log),
				"proj",
				a.id,
				aTurn1.id,
			),
		).toEqual({ left: false });
		const queue = (await g.gateSlotView()).queue;
		expect(queue).toHaveLength(1);
		expect(queue[0]).toMatchObject({ task: a.id, turn: aTurn2.id });
	});

	test("the queue leave keeps the holder when no waiter row matches", async () => {
		const g = await openGlobal();
		const p = await openProject(`p-leave-holder-${seq}`);
		const a = await p.createTask("gate holder");
		const aTurn = await p.startTurn(a.id, "work", "holder turn", null);
		await g.gateSlotAcquire({
			project: "proj",
			task: a.id,
			turn: aTurn.id,
			class: "suite",
			now: 1_000,
		});
		const log: string[] = [];
		// No waiter row: the leave answers left:false and the holder stays.
		expect(
			await leaveGateSlotQueue(
				opsFor(g, { proj: p }, log),
				"proj",
				a.id,
				aTurn.id,
			),
		).toEqual({ left: false });
		expect((await g.gateSlotView()).holder).toMatchObject({ task: a.id });
	});

	test("the queue leave answers an error on a broken store, never the no-waiter body", async () => {
		// Blocker [hidden-cleanup-failure]: a failed delete must not answer 200
		// with the same {left:false} body as an absent row — the live row would
		// keep blocking the queue head invisibly. The leave is request-scoped,
		// so the store error propagates and the route answers an error.
		await expect(
			leaveGateSlotQueue(
				{
					global: brokenGlobal(),
					storeFor: () => undefined,
					schedule: () => {},
					log: () => {},
				},
				"proj",
				"P1-1",
				1,
			),
		).rejects.toThrow("store down");
	});

	test("the drain estimate floors each gate and then follows the class's released gate times", async () => {
		const g = await openGlobal();
		const p = await openProject(`p-drain-${seq}`);
		const a = await p.createTask("gate holder");
		const aTurn = await p.startTurn(a.id, "work", "holder turn", null);
		const queued = { status: "queued", position: 3 } as const;
		// No released gate yet: the floor prices every entry ahead.
		expect(
			withDrainEstimate(g, "suite", queued, {
				units: 1,
				ahead: ["suite", "suite"],
			}),
		).toEqual({
			...queued,
			drainEstimateMs: 2 * GATE_DRAIN_FLOOR_MS,
		});
		// A granted result never reaches the estimate: the route answers it
		// bare, and a refused one maps to a 409 before the estimate runs.
		await g.gateSlotAcquire({
			project: "proj",
			task: a.id,
			turn: aTurn.id,
			class: "suite",
			now: 1_000,
		});
		// The holder's in-progress time never counts: only a released gate does.
		expect(
			withDrainEstimate(g, "suite", queued, { units: 1, ahead: ["suite"] })
				.status,
		).toBe("queued");
		expect(gateDrainEstimateMs(g, "suite", ["suite"], 1)).toBe(
			GATE_DRAIN_FLOOR_MS,
		);
		const out = await releaseGateSlotForTask(
			opsFor(g, { proj: p }, [], [], () => 1_000 + 1_800_000),
			"proj",
			a.id,
			aTurn.id,
		);
		expect(out).toEqual({ freed: true });
		// The released mean prices its class: one suite entry waits one suite
		// mean, a second entry waits the first's before its own.
		expect(gateDrainEstimateMs(g, "suite", ["suite"], 1)).toBe(1_800_000);
		expect(gateDrainEstimateMs(g, "suite", ["suite", "suite"], 1)).toBe(
			2 * 1_800_000,
		);
		// The other class keeps its own (empty) history and the floor: the
		// simulation prices each entry at its own class's mean (OTTR-1699).
		expect(gateDrainEstimateMs(g, "suite", ["mutation"], 1)).toBe(
			GATE_DRAIN_FLOOR_MS,
		);
		expect(gateDrainEstimateMs(g, "mutation", ["mutation"], 2)).toBe(
			GATE_DRAIN_FLOOR_MS,
		);
		// Another store's history is its own.
		expect(gateDrainEstimateMs(await openGlobal(), "suite", ["suite"], 1)).toBe(
			GATE_DRAIN_FLOOR_MS,
		);
	});

	test("a sweep that raced a poll-to-queue stamp keeps the reservation", async () => {
		// Blocker [queue-transition-sweep-race]: the sweep judged a SNAPSHOT. A
		// waiter whose budget ended stamps its row to queue-mode and its turn
		// ends while the sweep's liveness reads are in flight — the stale
		// poll/turn judgment then deleted a live board-queue reservation and
		// orphaned its hold. The store now revalidates turn AND mode at commit
		// time: a transitioned row is skipped, and the next read re-judges it.
		const g = await openGlobal();
		const p = await openProject(`p-race-${seq}`);
		const holder = await p.createTask("race holder");
		const waiter = await p.createTask("race waiter");
		const hTurn = await p.startTurn(holder.id, "work", "holder turn", null);
		const wTurn = await p.startTurn(waiter.id, "work", "waiter turn", null);
		await p.updateTask(waiter.id, {
			holdKind: "gate-slot",
			holdUntil: 3_000,
			needsReason: "waiting for the host gate slot (position 2)",
		});
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: holder.id,
				turn: hTurn.id,
				class: "suite",
				now: 1_000,
			}),
		).toEqual({ status: "granted" });
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: waiter.id,
				turn: wTurn.id,
				class: "suite",
				now: 1_001,
			}),
		).toEqual({ status: "queued", position: 2 });
		// Gate the sweep's liveness read, and land the budget-end transition
		// while the read is in flight: the row stamps to queue-mode (the same
		// turn, as the budget-end stamp does) and the turn ends.
		const gate = Promise.withResolvers<void>();
		const gatedStore = {
			getTask: (id: string) => p.getTask(id),
			updateTask: (id: string, patch: Record<string, unknown>) =>
				p.updateTask(id, patch),
			listTurns: async (id: string) => {
				await gate.promise;
				return p.listTurns(id);
			},
		};
		const raceOps: GateSlotOps = {
			global: g,
			storeFor: (project) =>
				project === "proj" ? (gatedStore as never) : undefined,
			schedule: () => {},
			log: () => {},
		};
		const sweep = sweepGateSlot(raceOps);
		// The sweep's liveness read is blocked on the gate. Land the budget-end
		// transition while it waits: the row stamps to queue-mode (the same turn,
		// as the budget-end stamp does) and the turn ends. Only then does the
		// read resume — it must judge the row by its CURRENT shape, not the
		// snapshot's.
		await g.gateSlotQueueStamp({
			project: "proj",
			task: waiter.id,
			turn: wTurn.id,
			class: "suite",
			now: 2_000,
		});
		await p.finishTurn(wTurn.id, { endedAt: 2_500 });
		gate.resolve();
		await sweep;
		// The transitioned reservation survived: the stale poll judgment did not
		// delete it, and the hold is not orphaned. The holder itself is live and
		// stays held (fail-closed kept it through the faulted read).
		const view = await g.gateSlotView();
		expect(view.holder).toMatchObject({ task: holder.id, turn: hTurn.id });
		expect(view.queue).toHaveLength(1);
		expect(view.queue[0]).toMatchObject({
			task: waiter.id,
			mode: "queue",
			turn: wTurn.id,
		});
		// The holder's service release then frees the slot; the tick-shaped
		// advance claims the surviving reservation, clears the hold, and kicks
		// the scheduler — the FIFO place is kept.
		const scheduleCalls: number[] = [];
		const out = await releaseGateSlotForTask(
			opsFor(g, { proj: p }, [], scheduleCalls),
			"proj",
			holder.id,
			hTurn.id,
		);
		expect(out).toEqual({ freed: true });
		expect(scheduleCalls).toHaveLength(1);
		const held = await p.getTask(waiter.id);
		expect(held?.holdKind).toBeNull();
		const claimedView = await g.gateSlotView();
		expect(claimedView.holder).toBeNull();
		expect(claimedView.queue[0]).toMatchObject({
			task: waiter.id,
			claimedAt: expect.any(Number),
		});
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: waiter.id,
				turn: wTurn.id,
				class: "suite",
				now: 4_000,
			}),
		).toEqual({ status: "granted" });
	});

	test("the release sweeps poll waiters whose turn is closed or whose store is gone", async () => {
		const g = await openGlobal();
		const p = await openProject(`p-dead-${seq}`);
		const a = await p.createTask("gate holder");
		const b = await p.createTask("gate ended waiter");
		const aTurn = await p.startTurn(a.id, "work", "holder turn", null);
		const bTurn = await p.startTurn(b.id, "work", "ended waiter turn", null);
		await g.gateSlotAcquire({
			project: "proj",
			task: a.id,
			turn: aTurn.id,
			class: "suite",
			now: 1_000,
		});
		// A ghost project's row waits first: no store backs it, which counts as
		// not live, so the sweep deletes that row too.
		await g.gateSlotAcquire({
			project: "ghost",
			task: "g-1",
			turn: 1,
			class: "suite",
			now: 1_500,
		});
		await g.gateSlotAcquire({
			project: "proj",
			task: b.id,
			turn: bTurn.id,
			class: "mutation",
			now: 2_000,
		});
		// The waiter's turn ENDS before the release: its row names a turn no
		// live settle will ever release the slot with, so promoting it would
		// leak the slot.
		await p.finishTurn(bTurn.id, { endedAt: 2_500 });
		const scheduleCalls: number[] = [];
		const log: string[] = [];
		const out = await releaseGateSlotForTask(
			opsFor(g, { proj: p }, log, scheduleCalls),
			"proj",
			a.id,
			aTurn.id,
		);
		expect(out).toEqual({ freed: true });
		// No queue-mode head exists, so the queue pass hands off nothing and the
		// scheduler needs no kick: the slot is simply free.
		expect(scheduleCalls).toHaveLength(0);
		// Both dead rows are gone and the slot stays free; the skipped cards
		// self-heal (their settle left them queued with no hold, so the
		// scheduler starts them fresh and their re-acquire re-inserts the row).
		expect(await g.gateSlotView()).toEqual({ holder: null, queue: [] });
		expect(log.join("\n")).toContain(`released by proj/${a.id}`);
		expect(log.join("\n")).toContain("swept 2 dead row(s)");
	});

	test("a restarted card's refreshed turn wins the grant", async () => {
		const g = await openGlobal();
		const p = await openProject(`p-heal-${seq}`);
		const a = await p.createTask("gate holder");
		const b = await p.createTask("gate restarted waiter");
		const aTurn = await p.startTurn(a.id, "work", "holder turn", null);
		await g.gateSlotAcquire({
			project: "proj",
			task: a.id,
			turn: aTurn.id,
			class: "suite",
			now: 1_000,
		});
		// The first waiter names the card's ended first turn (a real row id, so
		// the later restart's id is always higher — turn ids are per-task
		// autoincrements and the upsert refreshes only forward).
		const bDead = await p.startTurn(b.id, "work", "first turn", null);
		await p.finishTurn(bDead.id, { endedAt: 1_500 });
		await g.gateSlotAcquire({
			project: "proj",
			task: b.id,
			turn: bDead.id,
			class: "mutation",
			now: 2_000,
		});
		// The restart opens a real turn and re-acquires: the upsert refreshes
		// the row's turn forward and keeps the oldest requestedAt (the row's
		// place).
		const bTurn = await p.startTurn(b.id, "work", "restarted turn", null);
		await g.gateSlotAcquire({
			project: "proj",
			task: b.id,
			turn: bTurn.id,
			class: "mutation",
			now: 3_000,
		});
		let view = await g.gateSlotView();
		expect(view.queue).toHaveLength(1);
		expect(view.queue[0]).toMatchObject({
			task: b.id,
			turn: bTurn.id,
			mode: "poll",
			requestedAt: 2_000,
		});
		// The release frees only; the restarted card's own next acquire grants
		// through the head rule, with the refreshed turn as its identity.
		const scheduleCalls: number[] = [];
		const out = await releaseGateSlotForTask(
			opsFor(g, { proj: p }, [], scheduleCalls),
			"proj",
			a.id,
			aTurn.id,
		);
		expect(out).toEqual({ freed: true });
		view = await g.gateSlotView();
		expect(view.holder).toBeNull();
		expect(view.queue).toHaveLength(1);
		expect(
			await acquireGateSlot(
				opsFor(g, { proj: p }, [], [], () => 4_000),
				{ project: "proj", task: b.id, turn: bTurn.id, class: "mutation" },
				0,
				() => Promise.resolve(),
			),
		).toEqual({ status: "granted" });
		view = await g.gateSlotView();
		expect(view.holder).toMatchObject({
			project: "proj",
			task: b.id,
			turn: bTurn.id,
		});
		expect(view.queue).toHaveLength(0);
		expect(scheduleCalls).toHaveLength(0);
	});

	// The stale-run-queue-overwrite blocker (OTTR-1414): the real-store probe
	// from the work check. Turn ids are per-task autoincrements, so a turn
	// below the row's current one is always a superseded predecessor, and no
	// write of its hand may rewrite a newer reservation.
	test("a stale predecessor's acquire and stamp leave a replacement's queue reservation alone", async () => {
		const g = await openGlobal();
		const p = await openProject(`p-staleow-${seq}`);
		const holderCard = await p.createTask("gate staleow holder");
		const card = await p.createTask("gate staleow card");
		const hTurn = await p.startTurn(holderCard.id, "work", "holder turn", null);
		await g.gateSlotAcquire({
			project: "proj",
			task: holderCard.id,
			turn: hTurn.id,
			class: "suite",
			now: 1_000,
		});
		// The card's turn 2 is over; its replacement turn 3 holds the queue
		// reservation (the restarted card's board-queue wait).
		const dead = await p.startTurn(card.id, "work", "old turn", null);
		await p.finishTurn(dead.id, { endedAt: 2_000 });
		const live = await p.startTurn(card.id, "work", "replacement turn", null);
		await g.gateSlotQueueStamp({
			project: "proj",
			task: card.id,
			turn: live.id,
			class: "suite",
			now: 2_100,
		});
		let view = await g.gateSlotView();
		expect(view.queue).toHaveLength(1);
		expect(view.queue[0]).toMatchObject({
			task: card.id,
			turn: live.id,
			mode: "queue",
			class: "suite",
		});
		const requestedAt = view.queue[0]!.requestedAt;
		// The probe: the ended turn's acquire attempt (a long-poll still in
		// flight) must not rewrite the row under the dead turn. Before the fix
		// it flipped {turn: live, mode: queue} to {turn: dead, mode: poll}.
		await g.gateSlotAcquire({
			project: "proj",
			task: card.id,
			turn: dead.id,
			class: "suite",
			now: 2_200,
		});
		view = await g.gateSlotView();
		expect(view.queue).toHaveLength(1);
		expect(view.queue[0]).toMatchObject({
			task: card.id,
			turn: live.id,
			mode: "queue",
		});
		expect(view.queue[0]!.requestedAt).toBe(requestedAt);
		// The same guard behind the queue route's 409: a stale stamp changes
		// nothing, class included.
		await g.gateSlotQueueStamp({
			project: "proj",
			task: card.id,
			turn: dead.id,
			class: "mutation",
			now: 2_300,
		});
		view = await g.gateSlotView();
		expect(view.queue[0]).toMatchObject({
			task: card.id,
			turn: live.id,
			mode: "queue",
			class: "suite",
		});
		// The next read sweeps; the live reservation survives it.
		const log: string[] = [];
		await sweepGateSlot(opsFor(g, { proj: p }, log));
		view = await g.gateSlotView();
		expect(view.holder).toMatchObject({ task: holderCard.id });
		expect(view.queue).toHaveLength(1);
		expect(view.queue[0]).toMatchObject({
			task: card.id,
			turn: live.id,
			mode: "queue",
		});
	});

	test("a stale predecessor's acquire cannot grant over its replacement's head row", async () => {
		const g = await openGlobal();
		const p = await openProject(`p-stalegr-${seq}`);
		const card = await p.createTask("gate stalegr card");
		const dead = await p.startTurn(card.id, "work", "old turn", null);
		await p.finishTurn(dead.id, { endedAt: 1_000 });
		const live = await p.startTurn(card.id, "work", "replacement turn", null);
		await g.gateSlotQueueStamp({
			project: "proj",
			task: card.id,
			turn: live.id,
			class: "suite",
			now: 1_100,
		});
		// Slot free, the card's own row is the head: before the fix the stale
		// acquire granted here — it deleted the reservation and made the dead
		// turn the holder until the sweep freed it.
		const out = await g.gateSlotAcquire({
			project: "proj",
			task: card.id,
			turn: dead.id,
			class: "suite",
			now: 1_200,
		});
		expect(out.status).toBe("queued");
		let view = await g.gateSlotView();
		expect(view.holder).toBeNull();
		expect(view.queue).toHaveLength(1);
		expect(view.queue[0]).toMatchObject({
			task: card.id,
			turn: live.id,
			mode: "queue",
		});
		// The live replacement's own acquire grants through the head rule.
		const fresh = await g.gateSlotAcquire({
			project: "proj",
			task: card.id,
			turn: live.id,
			class: "suite",
			now: 1_300,
		});
		expect(fresh).toEqual({ status: "granted" });
		view = await g.gateSlotView();
		expect(view.holder).toMatchObject({ task: card.id, turn: live.id });
		expect(view.queue).toHaveLength(0);
	});

	// OTTR-1456 operator rule: a queue-mode head whose claim is more than 60
	// seconds old cannot stall the gate — the first poll waiter takes the free
	// unit, and the head keeps its place for its own later grant.
	test("a queue head whose claim is 61 seconds old hands the free gate to the first poll waiter", async () => {
		const g = await openGlobal();
		const p = await openProject(`p-stale1456-${seq}`);
		const headCard = await p.createTask("the stuck head");
		const headTurn = await p.startTurn(headCard.id, "work", "head turn", null);
		await g.gateSlotQueueStamp({
			project: "proj",
			task: headCard.id,
			turn: headTurn.id,
			class: "suite",
			now: 1_000,
		});
		// The tick pass claims the head and then cannot start it; the claim
		// goes stale on the row.
		expect(await g.gateSlotClaimHead("proj", headCard.id, 1_100)).toEqual({
			claimed: true,
		});
		const w = await p.createTask("the poll waiter");
		const wTurn = await p.startTurn(w.id, "work", "waiter turn", null);
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: w.id,
				turn: wTurn.id,
				class: "suite",
				now: 1_200,
			}),
		).toEqual({ status: "queued", position: 2 });
		// 61 seconds after the claim: the waiter takes the free gate, and the
		// head row keeps its request time, its claim and its place.
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: w.id,
				turn: wTurn.id,
				class: "suite",
				now: 1_100 + 61_000,
			}),
		).toEqual({ status: "granted" });
		const view = await g.gateSlotView();
		expect(view.holder).toMatchObject({
			project: "proj",
			task: w.id,
			turn: wTurn.id,
		});
		expect(view.queue).toEqual([
			{
				slotId: "host",
				project: "proj",
				task: headCard.id,
				turn: headTurn.id,
				class: "suite",
				mode: "queue",
				requestedAt: 1_000,
				claimedAt: 1_100,
			},
		]);
	});

	test("a 59 second old head claim keeps the poll waiter queued", async () => {
		const g = await openGlobal();
		const p = await openProject(`p-fresh1456-${seq}`);
		const headCard = await p.createTask("the claimed head");
		const headTurn = await p.startTurn(headCard.id, "work", "head turn", null);
		await g.gateSlotQueueStamp({
			project: "proj",
			task: headCard.id,
			turn: headTurn.id,
			class: "suite",
			now: 2_000,
		});
		expect(await g.gateSlotClaimHead("proj", headCard.id, 2_100)).toEqual({
			claimed: true,
		});
		const w = await p.createTask("the poll waiter");
		const wTurn = await p.startTurn(w.id, "work", "waiter turn", null);
		// Inside the 60 second window the head may still start, so the waiter
		// queues.
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: w.id,
				turn: wTurn.id,
				class: "suite",
				now: 2_100 + 59_000,
			}),
		).toEqual({ status: "queued", position: 2 });
		const view = await g.gateSlotView();
		expect(view.holder).toBeNull();
		expect(view.queue).toHaveLength(2);
	});

	test("two poll waiters at the same instant: exactly one takes the stale head's gate", async () => {
		const g = await openGlobal();
		const p = await openProject(`p-race1456-${seq}`);
		const headCard = await p.createTask("the stuck head");
		const headTurn = await p.startTurn(headCard.id, "work", "head turn", null);
		await g.gateSlotQueueStamp({
			project: "proj",
			task: headCard.id,
			turn: headTurn.id,
			class: "suite",
			now: 3_000,
		});
		expect(await g.gateSlotClaimHead("proj", headCard.id, 3_100)).toEqual({
			claimed: true,
		});
		const w1 = await p.createTask("the first waiter");
		const w1Turn = await p.startTurn(w1.id, "work", "w1 turn", null);
		const w2 = await p.createTask("the second waiter");
		const w2Turn = await p.startTurn(w2.id, "work", "w2 turn", null);
		// Both waiters queue while the claim is fresh; their places are 2 and 3.
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: w1.id,
				turn: w1Turn.id,
				class: "suite",
				now: 3_200,
			}),
		).toEqual({ status: "queued", position: 2 });
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: w2.id,
				turn: w2Turn.id,
				class: "suite",
				now: 3_300,
			}),
		).toEqual({ status: "queued", position: 3 });
		// The same instant: the first waiter's re-acquire takes the gate, the
		// second queues behind the new holder. Exactly one grant.
		const sameNow = 3_100 + 61_000;
		const ask = (task: string, turn: number) =>
			g.gateSlotAcquire({
				project: "proj",
				task,
				turn,
				class: "suite",
				now: sameNow,
			});
		const answers = await Promise.all([
			ask(w2.id, w2Turn.id),
			ask(w1.id, w1Turn.id),
		]);
		expect(answers.map((a) => a.status)).toEqual(["queued", "granted"]);
		const view = await g.gateSlotView();
		expect(view.holder).toMatchObject({ task: w1.id });
		expect(view.queue.map((r) => r.task)).toEqual([headCard.id, w2.id]);
	});

	test("after the bypass holder's release the head is first again and grants", async () => {
		const g = await openGlobal();
		const p = await openProject(`p-return1456-${seq}`);
		const headCard = await p.createTask("the head");
		const headTurn = await p.startTurn(headCard.id, "work", "head turn", null);
		await g.gateSlotQueueStamp({
			project: "proj",
			task: headCard.id,
			turn: headTurn.id,
			class: "suite",
			now: 4_000,
		});
		expect(await g.gateSlotClaimHead("proj", headCard.id, 4_100)).toEqual({
			claimed: true,
		});
		const w = await p.createTask("the poll waiter");
		const wTurn = await p.startTurn(w.id, "work", "waiter turn", null);
		// The waiter queues while the claim is fresh.
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: w.id,
				turn: wTurn.id,
				class: "suite",
				now: 4_200,
			}),
		).toEqual({ status: "queued", position: 2 });
		const headRow = (await g.gateSlotView()).queue[0];
		// The bypass must actually hand the gate to the waiter here, or the
		// release below frees nothing and this test fails at its first step.
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: w.id,
				turn: wTurn.id,
				class: "suite",
				now: 4_100 + 61_000,
			}),
		).toEqual({ status: "granted" });
		expect(await g.gateSlotRelease("proj", w.id, wTurn.id, 0)).toEqual({
			freed: true,
		});
		expect((await g.gateSlotView()).queue).toEqual([headRow!]);
		// The head kept its place, so its own acquire grants when its card
		// finally runs — no queue write, no reorder.
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: headCard.id,
				turn: headTurn.id,
				class: "suite",
				now: 4_100 + 62_000,
			}),
		).toEqual({ status: "granted" });
		const view = await g.gateSlotView();
		expect(view.holder).toMatchObject({ task: headCard.id, turn: headTurn.id });
		expect(view.queue).toHaveLength(0);
	});

	test("a same-id card in another project never counts as the head or the waiter", async () => {
		const g = await openGlobal();
		const p = await openProject(`p-sameid1456-${seq}`);
		const q = await openProject(`q-sameid1456-${seq}`);
		const headCard = await p.createTask("the stuck head");
		const headTurn = await p.startTurn(headCard.id, "work", "head turn", null);
		await g.gateSlotQueueStamp({
			project: "proj",
			task: headCard.id,
			turn: headTurn.id,
			class: "suite",
			now: 5_000,
		});
		expect(await g.gateSlotClaimHead("proj", headCard.id, 5_100)).toEqual({
			claimed: true,
		});
		// The head project's first poll waiter queues while the claim is fresh.
		const w = await p.createTask("the first poll waiter");
		const wTurn = await p.startTurn(w.id, "work", "waiter turn", null);
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: w.id,
				turn: wTurn.id,
				class: "suite",
				now: 5_200,
			}),
		).toEqual({ status: "queued", position: 2 });
		// The other project's card carries the SAME id as the head card, from
		// its own store and its own turn sequence.
		const other = await q.createTask(
			"the same-id card",
			null,
			"work",
			headCard.id,
		);
		const otherTurn = await q.startTurn(other.id, "work", "other turn", null);
		expect(
			await g.gateSlotAcquire({
				project: "proj2",
				task: other.id,
				turn: otherTurn.id,
				class: "suite",
				now: 5_300,
			}),
		).toEqual({ status: "queued", position: 3 });
		// The same-id card's re-acquire inside the stale window must not match
		// the head row: the task id alone never identifies a row across
		// projects, so it stays queued.
		expect(
			await g.gateSlotAcquire({
				project: "proj2",
				task: other.id,
				turn: otherTurn.id,
				class: "suite",
				now: 5_100 + 61_000,
			}),
		).toEqual({ status: "queued", position: 3 });
		// Neither does a card of the other project with the id of the first waiter.
		const twin = await q.createTask("the waiter's twin", null, "work", w.id);
		const twinTurn = await q.startTurn(twin.id, "work", "twin turn", null);
		expect(
			await g.gateSlotAcquire({
				project: "proj2",
				task: twin.id,
				turn: twinTurn.id,
				class: "suite",
				now: 5_100 + 61_000,
			}),
		).toEqual({ status: "queued", position: 4 });
		// The stale-head hand goes to the head project's first poll waiter.
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: w.id,
				turn: wTurn.id,
				class: "suite",
				now: 5_100 + 61_000,
			}),
		).toEqual({ status: "granted" });
		const view = await g.gateSlotView();
		expect(view.holder).toMatchObject({ project: "proj", task: w.id });
		expect(view.queue.map((r) => [r.project, r.task])).toEqual([
			["proj", headCard.id],
			["proj2", other.id],
			["proj2", twin.id],
		]);
	});

	describe("what ends the bypass of a stale queue head (OTTR-1456)", () => {
		const CLAIMED = 6_100;
		const LATE = CLAIMED + 61_000;

		/** A free gate behind a claimed head in queue mode, and one poll waiter. */
		async function staleHead(headClass: "suite" | "mutation") {
			const g = await openGlobal();
			const p = await openProject(`p-end1456-${seq}`);
			const card = async () => {
				const { id } = await p.createTask("a card");
				const turn = await p.startTurn(id, "work", "a turn", null);
				return { project: "proj", task: id, turn: turn.id };
			};
			const head = await card();
			await g.gateSlotQueueStamp({ ...head, class: headClass, now: 6_000 });
			await g.gateSlotClaimHead("proj", head.task, CLAIMED);
			return { g, p, card, waiter: await card() };
		}

		test("a mutation at the head keeps the gate from a later suite", async () => {
			const { g, waiter } = await staleHead("mutation");
			const suite = { ...waiter, class: "suite" as const };
			await g.gateSlotAcquire({ ...suite, now: 6_200 });
			expect((await g.gateSlotAcquire({ ...suite, now: LATE })).status).toBe(
				"queued",
			);
			expect((await g.gateSlotView()).holder).toBeNull();
		});

		test("a mutation in the queue keeps the gate from a later suite", async () => {
			const { g, card, waiter } = await staleHead("suite");
			const suite = { ...waiter, class: "suite" as const };
			await g.gateSlotQueueStamp({
				...(await card()),
				class: "mutation",
				now: 6_150,
			});
			await g.gateSlotAcquire({ ...suite, now: 6_200 });
			expect((await g.gateSlotAcquire({ ...suite, now: LATE })).status).toBe(
				"queued",
			);
			expect((await g.gateSlotView()).holder).toBeNull();
		});

		test("a late request of an ended turn takes nothing from its replacement", async () => {
			const { g, p, waiter } = await staleHead("suite");
			const ended = { ...waiter, class: "suite" as const };
			const next = await p.startTurn(waiter.task, "work", "next turn", null);
			const live = { ...ended, turn: next.id };
			await g.gateSlotAcquire({ ...live, now: 6_200 });
			expect((await g.gateSlotAcquire({ ...ended, now: LATE })).status).toBe(
				"queued",
			);
			const view = await g.gateSlotView();
			expect(view.holder).toBeNull();
			expect(view.queue.map((r) => r.turn)).toContain(next.id);
			expect(await g.gateSlotAcquire({ ...live, now: LATE })).toEqual({
				status: "granted",
			});
		});
	});
	test("the acquire loop stops once its caller's turn is no longer live", async () => {
		const g = await openGlobal();
		const p = await openProject(`p-staleloop-${seq}`);
		const holderCard = await p.createTask("gate staleloop holder");
		const card = await p.createTask("gate staleloop card");
		const hTurn = await p.startTurn(holderCard.id, "work", "holder turn", null);
		await g.gateSlotAcquire({
			project: "proj",
			task: holderCard.id,
			turn: hTurn.id,
			class: "suite",
			now: 1_000,
		});
		const dead = await p.startTurn(card.id, "work", "polling turn", null);
		const ops = opsFor(g, { proj: p }, [], [], () => 2_000);
		// The loop parks in every pause; each release lets exactly one more
		// attempt structure run, so the interleaving stays deterministic.
		const pauses: Array<() => void> = [];
		const gatedPause = (): Promise<void> => {
			const { promise, resolve } = Promise.withResolvers<void>();
			pauses.push(resolve);
			return promise;
		};
		const loop = acquireGateSlot(
			ops,
			{ project: "proj", task: card.id, turn: dead.id, class: "suite" },
			10_000,
			gatedPause,
		);
		// The first attempt lands (the live turn polls; its row is a poll
		// waiter) and the loop parks in its first pause.
		while ((await g.gateSlotView()).queue.length === 0) await nap(5);
		expect(await g.gateSlotView()).toMatchObject({
			holder: { task: holderCard.id },
			queue: [{ task: card.id, turn: dead.id, mode: "poll" }],
		});
		// Mid-wait the turn ends; the replacement stamps the queue reservation.
		await p.finishTurn(dead.id, { endedAt: 2_100 });
		const live = await p.startTurn(card.id, "work", "replacement turn", null);
		await g.gateSlotQueueStamp({
			project: "proj",
			task: card.id,
			turn: live.id,
			class: "suite",
			now: 2_200,
		});
		// The parked loop resumes: its per-attempt liveness check sees the dead
		// turn and returns without another acquire. Before the fix the loop
		// kept acquiring under the dead turn for the whole budget and rewrote
		// the row to {turn: dead, mode: poll}, which the next sweep deleted.
		pauses.shift()?.();
		const out = await loop;
		expect(out.status).toBe("queued");
		const view = await g.gateSlotView();
		expect(view.holder).toMatchObject({ task: holderCard.id });
		expect(view.queue).toHaveLength(1);
		expect(view.queue[0]).toMatchObject({
			task: card.id,
			turn: live.id,
			mode: "queue",
		});
	});

	test("the hold clear only touches a card that still waits as queued", async () => {
		const g = await openGlobal();
		const p = await openProject(`p-stale-${seq}`);
		const a = await p.createTask("gate holder");
		const b = await p.createTask("gate moved on");
		const aTurn = await p.startTurn(a.id, "work", "holder turn", null);
		const bTurn = await p.startTurn(b.id, "work", "moved-on turn", null);
		await p.updateTask(b.id, {
			state: "needs_you",
			holdKind: "gate-slot",
			holdUntil: 3_000,
		});
		await g.gateSlotAcquire({
			project: "proj",
			task: a.id,
			turn: aTurn.id,
			class: "suite",
			now: 1_000,
		});
		await g.gateSlotQueueStamp({
			project: "proj",
			task: b.id,
			turn: bTurn.id,
			class: "suite",
			now: 2_000,
		});
		const scheduleCalls: number[] = [];
		const log: string[] = [];
		await releaseGateSlotForTask(
			opsFor(g, { proj: p }, log, scheduleCalls),
			"proj",
			a.id,
			aTurn.id,
		);
		// The queue pass claimed the head, but the card left the queued state
		// meanwhile: its holds stay exactly as they are now, and its row is
		// swept because a needs_you card must never be handed the slot.
		const held = await p.getTask(b.id);
		expect(held?.holdUntil).toBe(3_000);
		expect(held?.holdKind).toBe("gate-slot");
		expect(await g.gateSlotView()).toEqual({ holder: null, queue: [] });
		expect(scheduleCalls).toHaveLength(0);
	});

	test("stamp refreshes the holds of queued unclaimed rows only", async () => {
		const g = await openGlobal();
		const p = await openProject(`p-stamp-${seq}`);
		const a = await p.createTask("gate holder");
		const b = await p.createTask("gate claimed waiter");
		const c = await p.createTask("gate waiting waiter");
		const d = await p.createTask("gate left the queue");
		const aTurn = await p.startTurn(a.id, "work", "holder turn", null);
		const bTurn = await p.startTurn(b.id, "work", "claimed turn", null);
		const cTurn = await p.startTurn(c.id, "work", "waiting turn", null);
		const dTurn = await p.startTurn(d.id, "work", "left turn", null);
		await p.updateTask(d.id, { state: "needs_you" });
		await g.gateSlotAcquire({
			project: "proj",
			task: a.id,
			turn: aTurn.id,
			class: "suite",
			now: 1_000,
		});
		await g.gateSlotQueueStamp({
			project: "proj",
			task: b.id,
			turn: bTurn.id,
			class: "suite",
			now: 2_000,
		});
		await g.gateSlotQueueStamp({
			project: "proj",
			task: c.id,
			turn: cTurn.id,
			class: "suite",
			now: 2_000,
		});
		await g.gateSlotQueueStamp({
			project: "proj",
			task: d.id,
			turn: dTurn.id,
			class: "suite",
			now: 2_000,
		});
		const scheduleCalls: number[] = [];
		// The release's queue pass claims b, the head queue row, so the stamp
		// pass must skip it.
		await releaseGateSlotForTask(
			opsFor(g, { proj: p }, [], scheduleCalls),
			"proj",
			a.id,
			aTurn.id,
		);
		const ops = opsFor(g, { proj: p }, [], [], () => 10_000);
		await stampGateSlotHolds(ops);
		expect(scheduleCalls).toHaveLength(1); // the release's queue pass, never the stamp pass
		const claimed = await p.getTask(b.id);
		expect(claimed?.holdUntil).toBeNull();
		const stamped = await p.getTask(c.id);
		expect(stamped?.holdKind).toBe("gate-slot");
		expect(stamped?.holdUntil).toBe(20_000);
		// Position counts every row, claimed ones included, like an acquire answer:
		// the release left the slot free (the queue-mode head only gains a claim),
		// so c's position is its plain rank 2.
		expect(stamped?.needsReason).toBe(
			"waiting for the host gate slot (position 2)",
		);
		const skipped = await p.getTask(d.id);
		expect(skipped?.holdUntil).toBeNull();
		expect(skipped?.needsReason).toBeNull();
	});

	test("a message of a person ends the wait, and a lone dot keeps it", async () => {
		const g = await openGlobal();
		const p = await openProject(`p-message-${seq}`);
		const waiting = async (pendingPrompt: string): Promise<string> => {
			const t = await p.createTask("gate waiter");
			const turn = await p.startTurn(t.id, "merge", "waiting turn", null);
			await g.gateSlotQueueStamp({
				project: "proj",
				task: t.id,
				turn: turn.id,
				class: "suite",
				now: 1_000,
			});
			await p.updateTask(t.id, {
				holdKind: "gate-slot",
				holdUntil: 9_000,
				pendingPrompt,
				pendingBy: "user",
			});
			return t.id;
		};
		const told = await waiting("Do not wait for the slot.");
		const dot = await waiting(".");
		await stampGateSlotHolds(opsFor(g, { proj: p }, [], [], () => 5_000));
		expect(await p.getTask(told)).toMatchObject({
			state: "queued",
			holdKind: null,
			holdUntil: null,
			pendingPrompt: "Do not wait for the slot.",
		});
		expect(await p.getTask(dot)).toMatchObject({
			holdKind: "gate-slot",
			holdUntil: 15_000,
		});
		// Without its row, the finished card never waits for a slot that it did not ask for.
		expect((await g.gateSlotView()).queue.map((row) => row.task)).toEqual([
			dot,
		]);
	});

	test("an intentional board-queue wait survives its turn's end", async () => {
		// Blocker [board-queue-liveness]: a queue-mode row is an INTENTIONAL wait
		// without a live turn (the card ended its turn into the board queue), so
		// mode-blind turn liveness swept it away, orphaned its hold, and let a
		// newcomer jump the FIFO. The queue entry's liveness is the card's queued
		// state, not its dead turn id.
		const g = await openGlobal();
		const p = await openProject(`p-queuewait-${seq}`);
		const holder = await p.createTask("queue wait holder");
		const waiter = await p.createTask("queue wait card");
		const newcomer = await p.createTask("queue wait newcomer");
		const hTurn = await p.startTurn(holder.id, "work", "holder turn", null);
		await p.startTurn(newcomer.id, "work", "newcomer turn", null);
		await p.updateTask(waiter.id, {
			holdKind: "gate-slot",
			holdUntil: 3_000,
			needsReason: "waiting for the host gate slot (position 1)",
		});
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: holder.id,
				turn: hTurn.id,
				class: "suite",
				now: 1_000,
			}),
		).toEqual({ status: "granted" });
		// The board-queue reservation names a turn that has already ended: the
		// wait is the card's queued state, not a live run.
		await g.gateSlotQueueStamp({
			project: "proj",
			task: waiter.id,
			turn: 999_999,
			class: "suite",
			now: 2_000,
		});
		const scheduleCalls: number[] = [];
		const log: string[] = [];
		const out = await releaseGateSlotForTask(
			opsFor(g, { proj: p }, log, scheduleCalls),
			"proj",
			holder.id,
			hTurn.id,
		);
		expect(out).toEqual({ freed: true });
		// The reservation survived the sweep and the queue advanced to it: the
		// head is claimed, its hold cleared, and the scheduler kicked.
		const view = await g.gateSlotView();
		expect(view.holder).toBeNull();
		expect(view.queue).toHaveLength(1);
		expect(view.queue[0]).toMatchObject({
			task: waiter.id,
			claimedAt: expect.any(Number),
		});
		const stamped = await p.getTask(waiter.id);
		expect(stamped?.holdKind).toBeNull();
		expect(scheduleCalls).toHaveLength(1);
		// The restarted card's own acquire grants: it is the claimed head and the
		// slot is free — before a newcomer can take the slot.
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: waiter.id,
				turn: 999_999,
				class: "suite",
				now: 4_000,
			}),
		).toEqual({ status: "granted" });
		const after = await g.gateSlotAcquire({
			project: "proj",
			task: newcomer.id,
			turn: (await p.listTurns(newcomer.id))
				.filter((t) => t.endedAt === null)
				.at(-1)!.id,
			class: "suite",
			now: 4_001,
		});
		expect(after).toEqual({ status: "queued", position: 2 });
	});

	test("a claimed reservation survives its card's dispatch transition", async () => {
		// Blocker [queue-transition-liveness]: the scheduler moving the claimed
		// card to preparing is the claim WORKING; mode-blind queue liveness (the
		// card must stay state-queued) swept the claimed row at that moment and
		// granted a newcomer while the claimed card ran its gate.
		const g = await openGlobal();
		const p = await openProject(`p-claimrun-${seq}`);
		const holder = await p.createTask("claim run holder");
		const claimed = await p.createTask("claim run claimed");
		const newcomer = await p.createTask("claim run newcomer");
		const hTurn = await p.startTurn(holder.id, "work", "holder turn", null);
		const claimedTurn = await p.startTurn(
			claimed.id,
			"work",
			"claimed turn",
			null,
		);
		await p.startTurn(newcomer.id, "work", "newcomer turn", null);
		await p.updateTask(claimed.id, { state: "preparing" });
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: holder.id,
				turn: hTurn.id,
				class: "suite",
				now: 1_000,
			}),
		).toEqual({ status: "granted" });
		await g.gateSlotQueueStamp({
			project: "proj",
			task: claimed.id,
			turn: claimedTurn.id,
			class: "suite",
			now: 2_000,
		});
		const scheduleCalls: number[] = [];
		const out = await releaseGateSlotForTask(
			opsFor(g, { proj: p }, [], scheduleCalls),
			"proj",
			holder.id,
			hTurn.id,
		);
		expect(out).toEqual({ freed: true });
		// The claimed reservation survived the sweep across the preparing
		// transition; the newcomer never queued a row (it has not acquired yet).
		const view = await g.gateSlotView();
		expect(view.holder).toBeNull();
		expect(view.queue.map((r) => r.task)).toEqual([claimed.id]);
		// The dispatched card's own acquire still wins its claim immediately.
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: claimed.id,
				turn: claimedTurn.id,
				class: "suite",
				now: 3_000,
			}),
		).toEqual({ status: "granted" });
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: newcomer.id,
				turn: (await p.listTurns(newcomer.id))
					.filter((t) => t.endedAt === null)
					.at(-1)!.id,
				class: "suite",
				now: 3_001,
			}),
		).toEqual({ status: "queued", position: 2 });
	});

	test("a failing task write logs and the stamp pass continues", async () => {
		const g = await openGlobal();
		const sick = await openProject(`p-sick-${seq}`);
		const well = await openProject(`p-well-${seq}`);
		const b = await sick.createTask("gate sick waiter");
		const c = await well.createTask("gate well waiter");
		await g.gateSlotQueueStamp({
			project: "sick",
			task: b.id,
			turn: 1,
			class: "suite",
			now: 1_000,
		});
		await g.gateSlotQueueStamp({
			project: "well",
			task: c.id,
			turn: 2,
			class: "suite",
			now: 1_000,
		});
		const log: string[] = [];
		const ops: GateSlotOps = {
			global: g,
			storeFor: (project) =>
				project === "sick"
					? {
							getTask: (id) => sick.getTask(id),
							updateTask: async () => {
								throw new Error("disk full");
							},
							listTurns: (id) => sick.listTurns(id),
						}
					: well,
			schedule: () => {},
			log: (line) => {
				log.push(line);
			},
			now: () => 5_000,
		};
		await stampGateSlotHolds(ops);
		expect(log.join("\n")).toContain(`gate-slot stamp failed for sick/${b.id}`);
		expect(log.join("\n")).toContain("disk full");
		const stamped = await well.getTask(c.id);
		expect(stamped?.holdKind).toBe("gate-slot");
		// No holder holds the slot here, so the row's position is its plain rank:
		// sick/b waits first, well/c second.
		expect(stamped?.needsReason).toBe(
			"waiting for the host gate slot (position 2)",
		);
	});

	test("reap unclaims stale claims and never throws on a missing task", async () => {
		const g = await openGlobal();
		const p = await openProject(`p-reap-${seq}`);
		const a = await p.createTask("gate holder");
		const b = await p.createTask("gate stuck waiter");
		const aTurn = await p.startTurn(a.id, "work", "holder turn", null);
		const bTurn = await p.startTurn(b.id, "work", "stuck turn", null);
		await g.gateSlotAcquire({
			project: "proj",
			task: a.id,
			turn: aTurn.id,
			class: "suite",
			now: 1_000,
		});
		await g.gateSlotQueueStamp({
			project: "proj",
			task: b.id,
			turn: bTurn.id,
			class: "suite",
			now: 2_000,
		});
		// The release's queue pass claims b at clock 1000 (ops clock), so the
		// claim is 1000 ms old.
		const ops = opsFor(g, { proj: p }, [], [], () => 1_000);
		await releaseGateSlotForTask(ops, "proj", a.id, aTurn.id);
		expect((await g.gateSlotView()).queue[0]?.claimedAt).toBe(1_000);
		// A claim exactly at maxAge stays; one ms older expires.
		await reapGateSlotClaims(opsFor(g, {}, [], [], () => 1_000 + 600_000));
		expect((await g.gateSlotView()).queue[0]?.claimedAt).toBe(1_000);
		const log: string[] = [];
		await reapGateSlotClaims(opsFor(g, {}, log, [], () => 1_000 + 600_000 + 1));
		expect((await g.gateSlotView()).queue[0]?.claimedAt).toBeNull();
		expect(log.join("\n")).toContain(`claim expired for proj/${b.id}`);
		// The re-stamp of an expired claim whose project is gone must not throw.
		await stampGateSlotHolds(opsFor(g, {}, [], [], () => 2_000));
		expect((await g.gateSlotView()).queue[0]).toMatchObject({
			task: b.id,
			claimedAt: null,
		});
	});

	test("a failing store release logs and answers freed:false without throwing", async () => {
		const log: string[] = [];
		const scheduleCalls: number[] = [];
		const out = await releaseGateSlotForTask(
			{
				global: brokenGlobal(),
				storeFor: () => undefined,
				schedule: () => {
					scheduleCalls.push(1);
				},
				log: (line) => {
					log.push(line);
				},
			},
			"proj",
			"gone",
			1,
		);
		expect(out).toEqual({ freed: false });
		expect(scheduleCalls).toHaveLength(0);
		expect(log.join("\n")).toContain("gate-slot release failed for proj/gone");
		expect(log.join("\n")).toContain("store down");
	});

	test("a failing hold clear logs and the release still hands off", async () => {
		const g = await openGlobal();
		const p = await openProject(`p-clear-${seq}`);
		const a = await p.createTask("gate holder");
		const b = await p.createTask("gate handed off");
		const aTurn = await p.startTurn(a.id, "work", "holder turn", null);
		const bTurn = await p.startTurn(b.id, "work", "hand-off turn", null);
		await g.gateSlotAcquire({
			project: "proj",
			task: a.id,
			turn: aTurn.id,
			class: "suite",
			now: 1_000,
		});
		await g.gateSlotQueueStamp({
			project: "proj",
			task: b.id,
			turn: bTurn.id,
			class: "mutation",
			now: 2_000,
		});
		const log: string[] = [];
		const scheduleCalls: number[] = [];
		const out = await releaseGateSlotForTask(
			{
				global: g,
				storeFor: () => ({
					getTask: async () => ({
						id: "b",
						state: "queued",
						cancelledAt: null,
						pendingBy: null,
						pendingPrompt: null,
						pendingImages: [],
					}),
					updateTask: async () => {
						throw new Error("disk full");
					},
					listTurns: (id) => p.listTurns(id),
				}),
				schedule: () => {
					scheduleCalls.push(1);
				},
				log: (line) => {
					log.push(line);
				},
			},
			"proj",
			a.id,
			aTurn.id,
		);
		expect(out).toEqual({ freed: true });
		// The claim stands (the reap expires it and the card's own acquire grants
		// through the head rule), and the scheduler kick still fires.
		expect(scheduleCalls).toHaveLength(1);
		expect(log.join("\n")).toContain(`could not clear proj/${b.id}`);
		expect(log.join("\n")).toContain("disk full");
		expect(log.join("\n")).toContain(`handed to proj/${b.id}`);
		expect((await g.gateSlotView()).queue[0]).toMatchObject({
			task: b.id,
			mode: "queue",
			claimedAt: expect.any(Number),
		});
	});

	test("a release completes while a settle holds the project transaction open", async () => {
		const g = await openGlobal();
		const p = await openProject(`p-lock-${seq}`);
		const a = await p.createTask("gate settle holder");
		const b = await p.createTask("gate route waiter");
		const aTurn = await p.startTurn(a.id, "work", "holder turn", null);
		const bTurn = await p.startTurn(b.id, "work", "waiter turn", null);
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: a.id,
				turn: aTurn.id,
				class: "suite",
				now: 1_000,
			}),
		).toEqual({ status: "granted" });
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: b.id,
				turn: bTurn.id,
				class: "suite",
				now: 2_000,
			}),
		).toEqual({ status: "queued", position: 2 });
		const log: string[] = [];
		const ops = opsFor(g, { proj: p }, log);
		// BLOCKER 2 (pre-merge review, lock inversion): the settle shape holds the
		// project store's transaction while it releases (chain S), and the route
		// shape releases concurrently from its own chain (chain F). The old
		// design resolved the waiter's liveness through listTurns INSIDE the
		// global transaction, so F held the global queue across a project read
		// while S's own release blocked behind it on the same global queue, with
		// S's transaction still open — both froze. Design v2 keeps every global
		// transaction free of cross-store awaits: F's liveness read waits for S's
		// transaction without holding anything global, and S's release (whose
		// reads join S's own open transaction) completes.
		const started = Promise.withResolvers<void>();
		const routeEntered = Promise.withResolvers<void>();
		// Chain S (the settle): holds the project transaction across its release.
		// The real wall-clock race at the end is the only timer here: a lock
		// inversion deadlocks, so no deterministic signal exists to await — the
		// race detects the hang. Everything else sequences on promise latches.
		const settleShape = p.transaction(async () => {
			started.resolve();
			// The settle's release must start only after the route's release
			// entered its liveness read: that ordering is what the old design
			// turned into a cycle.
			await routeEntered.promise;
			return releaseGateSlotForTask(ops, "proj", a.id, aTurn.id);
		});
		await started.promise;
		// Chain F (the route): releases from its own chain, outside the
		// transaction's async scope. Its first liveness read resolves the latch.
		const routeOps: GateSlotOps = {
			...ops,
			storeFor: (project) => {
				routeEntered.resolve();
				return ops.storeFor(project);
			},
		};
		const routeShape = releaseGateSlotForTask(routeOps, "proj", a.id, aTurn.id);
		await routeEntered.promise;
		const outcome = await Promise.race([
			Promise.all([settleShape, routeShape]).then((results) => ({
				settled: true as const,
				results,
			})),
			nap(2_000).then(() => ({ settled: false as const, results: null })),
		]);
		// BOTH the settle transaction and the route release complete within 2 s.
		expect(outcome.settled).toBe(true);
		if (!outcome.settled) return; // narrows for the assertions below
		const [fromSettle, fromRoute] = outcome.results;
		expect(fromSettle).toEqual({ freed: true });
		// The settle freed the slot first; the route's release is a no-op.
		expect(fromRoute).toEqual({ freed: false });
		// The project queue is not wedged: a plain read completes.
		expect((await p.listTurns(a.id)).some((turn) => turn.id === aTurn.id)).toBe(
			true,
		);
		// The waiter row survived both sweeps: its turn is still open, and the
		// slot reads free with the poll head in place for its own next acquire.
		const view = await g.gateSlotView();
		expect(view.holder).toBeNull();
		expect(view.queue).toHaveLength(1);
		expect(view.queue[0]).toMatchObject({ task: b.id, mode: "poll" });
	});

	test("a dead poll waiter is never promoted; its row drops and the slot frees", async () => {
		const g = await openGlobal();
		const p = await openProject(`p-stale-promo-${seq}`);
		const a = await p.createTask("gate holder");
		const b = await p.createTask("gate dead waiter");
		const c = await p.createTask("gate next card");
		const aTurn = await p.startTurn(a.id, "work", "holder turn", null);
		const bTurn = await p.startTurn(b.id, "work", "dead waiter turn", null);
		const cTurn = await p.startTurn(c.id, "work", "next turn", null);
		await g.gateSlotAcquire({
			project: "proj",
			task: a.id,
			turn: aTurn.id,
			class: "suite",
			now: 1_000,
		});
		// B polls with a live turn, whose run then ENDS before the release: the
		// promotion gate must treat B as dead (BLOCKER 1, pre-merge review).
		await g.gateSlotAcquire({
			project: "proj",
			task: b.id,
			turn: bTurn.id,
			class: "mutation",
			now: 2_000,
		});
		await p.finishTurn(bTurn.id, { endedAt: 2_500 });
		const scheduleCalls: number[] = [];
		const log: string[] = [];
		const out = await releaseGateSlotForTask(
			opsFor(g, { proj: p }, log, scheduleCalls),
			"proj",
			a.id,
			aTurn.id,
		);
		expect(out).toEqual({ freed: true });
		// B was NOT promoted (the holder row is gone and stays gone), B's row is
		// dropped by the sweep, and the slot reads free.
		expect(await g.gateSlotView()).toEqual({ holder: null, queue: [] });
		expect(scheduleCalls).toHaveLength(0);
		expect(log.join("\n")).toContain(`released by proj/${a.id}`);
		// The freed slot grants the next comer's own acquire at once.
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: c.id,
				turn: cTurn.id,
				class: "suite",
				now: 3_000,
			}),
		).toEqual({ status: "granted" });
		expect((await g.gateSlotView()).holder).toMatchObject({ task: c.id });
	});

	test("the queue pass claims a live unclaimed queue head, clears its hold, and schedules", async () => {
		const g = await openGlobal();
		const p = await openProject(`p-advance-${seq}`);
		const b = await p.createTask("gate tick waiter");
		const bTurn = await p.startTurn(b.id, "work", "tick waiter turn", null);
		await p.updateTask(b.id, {
			holdKind: "gate-slot",
			holdUntil: 3_000,
			needsReason: "waiting for the host gate slot (position 2)",
		});
		await g.gateSlotQueueStamp({
			project: "proj",
			task: b.id,
			turn: bTurn.id,
			class: "mutation",
			now: 1_000,
		});
		const scheduleCalls: number[] = [];
		const log: string[] = [];
		// The tick-shaped repair (design v2): holder null, B the queue-mode head,
		// live and unclaimed — the pass claims it, clears its hold, and kicks the
		// scheduler.
		await advanceGateSlotQueue(opsFor(g, { proj: p }, log, scheduleCalls));
		expect(scheduleCalls).toHaveLength(1);
		const view = await g.gateSlotView();
		expect(view.holder).toBeNull();
		expect(view.queue[0]).toMatchObject({
			project: "proj",
			task: b.id,
			mode: "queue",
			claimedAt: expect.any(Number),
		});
		const held = await p.getTask(b.id);
		expect(held?.holdUntil).toBeNull();
		expect(held?.holdKind).toBeNull();
		expect(held?.needsReason).toBe(
			"waiting for the host gate slot (position 2)",
		);
		expect(log.join("\n")).toContain(`handed to proj/${b.id}`);
		// The claimed head's own acquire then grants the slot.
		expect(
			await acquireGateSlot(
				opsFor(g, { proj: p }, [], [], () => 2_000),
				{ project: "proj", task: b.id, turn: bTurn.id, class: "mutation" },
				0,
				() => Promise.resolve(),
			),
		).toEqual({ status: "granted" });
		expect((await g.gateSlotView()).holder).toMatchObject({
			project: "proj",
			task: b.id,
			turn: bTurn.id,
		});
	});

	test("a faulting storeFor preserves the entries; the sweep only logs and never throws", async () => {
		// Blocker [fail-open-liveness]: a read fault is UNKNOWN, not dead. The
		// old rule swept on a fault and freed a live holder while its turn was
		// still open. Fail-closed: a fault preserves the holder and every row;
		// only a definitive read decides a sweep. A missing store stays a
		// definite negative (no store, no live run).
		const g = await openGlobal();
		await g.gateSlotAcquire({
			project: "p-1",
			task: "t-1",
			turn: 1,
			class: "suite",
			now: 1_000,
		});
		await g.gateSlotAcquire({
			project: "p-2",
			task: "t-2",
			turn: 2,
			class: "suite",
			now: 2_000,
		});
		const log: string[] = [];
		const ops: GateSlotOps = {
			global: g,
			storeFor: () => {
				throw new Error("registry down");
			},
			schedule: () => {},
			log: (line) => {
				log.push(line);
			},
		};
		await expect(sweepGateSlot(ops)).resolves.toBeUndefined();
		const kept = await g.gateSlotView();
		expect(kept.holder).toMatchObject({ project: "p-1", task: "t-1", turn: 1 });
		expect(kept.queue).toHaveLength(1);
		expect(kept.queue[0]).toMatchObject({ project: "p-2", task: "t-2" });
		expect(log.join("\n")).toContain("gate-slot liveness read failed");
		expect(log.join("\n")).toContain("registry down");
		// The no-store case stays a definite negative: the sweep drops both.
		const noStore: GateSlotOps = {
			global: g,
			storeFor: () => undefined,
			schedule: () => {},
			log: (line) => {
				log.push(line);
			},
		};
		await expect(sweepGateSlot(noStore)).resolves.toBeUndefined();
		expect(await g.gateSlotView()).toEqual({ holder: null, queue: [] });
	});

	test("a liveness fault preserves a live holder and grants no newcomer", async () => {
		// Blocker [fail-open-liveness] end to end: the holder's turn is open, the
		// liveness read faults, the sweep keeps the holder, and a newcomer stays
		// queued. Before the fix the same sequence freed the holder and granted
		// the newcomer while the holder ran its gate.
		const g = await openGlobal();
		const p = await openProject(`p-fault-${seq}`);
		const holder = await p.createTask("fault holder");
		const hTurn = await p.startTurn(holder.id, "work", "holder turn", null);
		const newcomer = await p.createTask("fault newcomer");
		const nTurn = await p.startTurn(newcomer.id, "work", "newcomer turn", null);
		await g.gateSlotAcquire({
			project: "proj",
			task: holder.id,
			turn: hTurn.id,
			class: "suite",
			now: 1_000,
		});
		const healthy = opsFor(g, { proj: p });
		const faultOps: GateSlotOps = {
			...healthy,
			storeFor: (project) =>
				project === "proj"
					? {
							getTask: (id) => p.getTask(id),
							updateTask: (id, patch) => p.updateTask(id, patch),
							listTurns: async () => {
								throw new Error("store busy");
							},
						}
					: undefined,
		};
		await expect(sweepGateSlot(faultOps)).resolves.toBeUndefined();
		const view = await g.gateSlotView();
		expect(view.holder).toMatchObject({ task: holder.id, turn: hTurn.id });
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: newcomer.id,
				turn: nTurn.id,
				class: "suite",
				now: 2_000,
			}),
		).toEqual({ status: "queued", position: 2 });
		// A later healthy read decides: the holder is live, so nothing sweeps.
		await sweepGateSlot(healthy);
		expect((await g.gateSlotView()).holder).toMatchObject({ task: holder.id });
	});

	test("a drop frees the holder of the task regardless of turn and advances the queue", async () => {
		const g = await openGlobal();
		const p = await openProject(`p-drop-${seq}`);
		const a = await p.createTask("gate cancelled holder");
		const b = await p.createTask("gate queued after drop");
		const aTurn = await p.startTurn(a.id, "work", "holder turn", null);
		const bTurn = await p.startTurn(b.id, "work", "queued turn", null);
		await p.updateTask(b.id, {
			holdKind: "gate-slot",
			holdUntil: 3_000,
		});
		await g.gateSlotAcquire({
			project: "proj",
			task: a.id,
			turn: aTurn.id,
			class: "suite",
			now: 1_000,
		});
		await g.gateSlotQueueStamp({
			project: "proj",
			task: b.id,
			turn: bTurn.id,
			class: "mutation",
			now: 2_000,
		});
		const scheduleCalls: number[] = [];
		const log: string[] = [];
		// The cancel path (design v2): the holder's rows drop, the holder frees
		// regardless of turn (a cancelled card can never hold again), and the
		// queue pass hands the freed slot to the next head.
		await dropGateSlotForTask(
			opsFor(g, { proj: p }, log, scheduleCalls),
			"proj",
			a.id,
		);
		const dropped = await g.gateSlotView();
		expect(dropped.holder).toBeNull();
		// The hand-off claims B's row (the row stays until the card's own
		// acquire consumes it), and the holder row is gone.
		expect(dropped.queue).toHaveLength(1);
		expect(dropped.queue[0]).toMatchObject({
			project: "proj",
			task: b.id,
			mode: "queue",
			claimedAt: expect.any(Number),
		});
		expect(scheduleCalls).toHaveLength(1);
		// B's run is live and still queued, so the hand-off cleared its hold.
		const handed = await p.getTask(b.id);
		expect(handed?.holdKind).toBeNull();
		expect(handed?.holdUntil).toBeNull();
		expect(log.join("\n")).not.toContain("gate-slot drop failed");
		expect(log.join("\n")).toContain(`handed to proj/${b.id}`);
		// The handed-off card's own acquire then grants the slot.
		expect(
			await acquireGateSlot(
				opsFor(g, { proj: p }, [], [], () => 2_000),
				{ project: "proj", task: b.id, turn: bTurn.id, class: "mutation" },
				0,
				() => Promise.resolve(),
			),
		).toEqual({ status: "granted" });
		expect((await g.gateSlotView()).holder).toMatchObject({
			project: "proj",
			task: b.id,
			turn: bTurn.id,
		});
	});

	test("three concurrent acquires serialize in request order", async () => {
		const g = await openGlobal();
		const p = await openProject(`p-sequence-${seq}`);
		const a = await p.createTask("gate sequence a");
		const b = await p.createTask("gate sequence b");
		const c = await p.createTask("gate sequence c");
		// Real turn rows: every acquire attempt sweeps first, and the sweep keeps
		// only entries whose run is the task's live open turn.
		const aTurn = await p.startTurn(a.id, "work", "a turn", null);
		const bTurn = await p.startTurn(b.id, "work", "b turn", null);
		const cTurn = await p.startTurn(c.id, "work", "c turn", null);
		let clock = 1_000;
		const ops = opsFor(g, { proj: p }, [], [], () => (clock += 25));
		// The pause only yields between store attempts (no real timer: the clock
		// budget below bounds the loop, so a broken wake still ends deterministically).
		const pause = () => Promise.resolve();
		// The calls run in order, so the store queue takes their first attempts in
		// call order: the requested order of the rows is the grant order.
		const fa = acquireGateSlot(
			ops,
			{ project: "proj", task: a.id, turn: aTurn.id, class: "suite" },
			5_000,
			pause,
		);
		const fb = acquireGateSlot(
			ops,
			{ project: "proj", task: b.id, turn: bTurn.id, class: "suite" },
			5_000,
			pause,
		);
		const fc2 = acquireGateSlot(
			ops,
			{ project: "proj", task: c.id, turn: cTurn.id, class: "suite" },
			5_000,
			pause,
		);
		expect(await fa).toEqual({ status: "granted" });
		let view = await g.gateSlotView();
		expect(view.holder).toMatchObject({ task: a.id, turn: aTurn.id });
		// The other two wait in requested order, as live poll rows.
		expect(view.queue.map((r) => r.task)).toEqual([b.id, c.id]);
		expect(view.queue.map((r) => r.mode)).toEqual(["poll", "poll"]);
		// The release frees only; the poll head's own next attempt grants.
		clock += 25;
		await g.gateSlotRelease("proj", a.id, aTurn.id, clock);
		expect(await fb).toEqual({ status: "granted" });
		view = await g.gateSlotView();
		expect(view.holder).toMatchObject({ task: b.id, turn: bTurn.id });
		expect(view.queue.map((r) => r.task)).toEqual([c.id]);
		clock += 25;
		await g.gateSlotRelease("proj", b.id, bTurn.id, clock);
		expect(await fc2).toEqual({ status: "granted" });
		view = await g.gateSlotView();
		expect(view.holder).toMatchObject({ task: c.id, turn: cTurn.id });
		clock += 25;
		await g.gateSlotRelease("proj", c.id, cTurn.id, clock);
		view = await g.gateSlotView();
		expect(view.holder).toBeNull();
		expect(view.queue).toHaveLength(0);
		// No card left the queued state on the way: no needs_you outcome happened.
		for (const card of [a, b, c]) {
			const row = await p.getTask(card.id);
			expect(row?.state).toBe("queued");
			expect(row?.needsReason).toBeNull();
		}
	}, 30_000);

	test("random acquire/stamp/release interleaves keep FIFO and one holder", async () => {
		const commandsArb = fc.array(
			fc.oneof(
				fc.record({
					kind: fc.constant("acquire" as const),
					who: fc.nat(2),
					turn: fc.nat(4),
				}),
				fc.record({
					kind: fc.constant("queue" as const),
					who: fc.nat(2),
					turn: fc.nat(4),
				}),
				fc.record({ kind: fc.constant("release" as const), who: fc.nat(2) }),
				fc.record({ kind: fc.constant("stamp" as const) }),
			),
			{ minLength: 1, maxLength: 30 },
		);
		await fc.assert(
			fc.asyncProperty(commandsArb, async (commands) => {
				const name = `p-prop-${seq++}`;
				const g = await openGlobal();
				const p = await openProject(name);
				try {
					const cards = [
						await p.createTask("gate prop zero"),
						await p.createTask("gate prop one"),
						await p.createTask("gate prop two"),
					];
					type ModelRow = {
						task: string;
						turn: number;
						mode: "poll" | "queue";
						claimed: boolean;
					};
					const PROJECT = "proj";
					let holder: { project: string; task: string; turn: number } | null =
						null;
					const rows: ModelRow[] = [];
					let clock = 1;
					const ops = opsFor(g, { [PROJECT]: p }, [], [], () => clock);
					const rankOf = (task: string) =>
						rows.findIndex((r) => r.task === task) + 1;
					const rowOf = (task: string) => rows.find((r) => r.task === task);
					for (const cmd of commands) {
						clock += 1;
						if (cmd.kind === "stamp") {
							await stampGateSlotHolds(ops);
						} else if (cmd.kind === "queue") {
							const card = cards[cmd.who]!.id;
							const row = rowOf(card);
							if (row === undefined)
								rows.push({
									task: card,
									turn: cmd.turn,
									mode: "queue",
									claimed: false,
								});
							else if (cmd.turn >= row.turn) {
								// The upsert refreshes the row's turn id and mode only
								// forward: a stale hand's whole update is a no-op (the
								// stale-run-queue-overwrite guard).
								row.mode = "queue";
								row.turn = cmd.turn;
							}
							await g.gateSlotQueueStamp({
								project: PROJECT,
								task: card,
								turn: cmd.turn,
								class: "suite",
								now: clock,
							});
						} else if (cmd.kind === "release") {
							const card = cards[cmd.who]!.id;
							// Design v2: the release frees only, on the exact
							// (project, task, turn) holder identity. It never promotes
							// and never touches the queue rows.
							const holderTurn =
								holder !== null && holder.task === card ? holder.turn : null;
							const out = await g.gateSlotRelease(
								PROJECT,
								card,
								holderTurn ?? 0,
								clock,
							);
							expect(out).toEqual({ freed: holderTurn !== null });
							if (holderTurn !== null) holder = null;
						} else {
							const card = cards[cmd.who]!.id;
							const own = rowOf(card);
							// The holder match is the full triple (project, task, turn):
							// turn ids collide across projects, so a turn-only match
							// would hand a phantom grant to another project's card.
							const idempotent =
								holder !== null &&
								holder.project === PROJECT &&
								holder.task === card &&
								holder.turn === cmd.turn;
							// The head rule (design v2): a free slot grants when no
							// waiter waits or the requester's own row is the current
							// head — any mode, claimed or not. A head row naming a
							// HIGHER turn belongs to the card's live replacement, so
							// the stale acquire grants neither there (the
							// stale-run-queue-overwrite guard).
							const headGrants =
								holder === null &&
								(rows.length === 0 ||
									(rows[0]!.task === card && cmd.turn >= rows[0]!.turn));
							// Send-back 3: a holder row of the same card naming a HIGHER
							// turn is the card's live replacement — this stale acquire
							// answers queued without writing the card's queue row (the
							// stamp's refresh moves forward for the same reason). The
							// generator's turns are arbitrary, so this case is live.
							const supersededHolder =
								holder !== null &&
								holder.project === PROJECT &&
								holder.task === card &&
								cmd.turn < holder.turn;
							const res = await g.gateSlotAcquire({
								project: PROJECT,
								task: card,
								turn: cmd.turn,
								class: "suite",
								now: clock,
							});
							if (supersededHolder) {
								expect(res).toEqual({
									status: "queued",
									position: (holder !== null ? 1 : 0) + 1,
								});
							} else if (idempotent || headGrants) {
								expect(res).toEqual({ status: "granted" });
								if (!idempotent) {
									const at = rows.findIndex((r) => r.task === card);
									if (at !== -1) rows.splice(at, 1);
									holder = { project: PROJECT, task: card, turn: cmd.turn };
								}
							} else {
								if (own === undefined)
									rows.push({
										task: card,
										turn: cmd.turn,
										mode: "poll",
										claimed: false,
									});
								else if (cmd.turn >= own.turn) {
									// The upsert refreshes the row's turn id and mode
									// only forward; a stale hand leaves the row alone.
									own.mode = "poll";
									own.turn = cmd.turn;
								}
								// The store counts the holder as place 1, so the answer
								// is the row's rank plus one while a holder keeps the slot.
								expect(res).toEqual({
									status: "queued",
									position: rankOf(card) + (holder === null ? 0 : 1),
								});
							}
						}
						// Every command leaves the store on exactly the model state.
						const view = await g.gateSlotView();
						if (holder === null) expect(view.holder).toBeNull();
						else
							expect(view.holder).toMatchObject({
								project: PROJECT,
								task: holder.task,
								turn: holder.turn,
							});
						expect(
							view.queue.map((r) => [
								r.task,
								r.turn,
								r.mode,
								r.claimedAt !== null,
							]),
						).toEqual(rows.map((r) => [r.task, r.turn, r.mode, r.claimed]));
						expect(new Set(view.queue.map((r) => r.task)).size).toBe(
							view.queue.length,
						);
					}
				} finally {
					await g.close();
					await p.close();
				}
			}),
			// Fixed seed and count: the gate run sees the same inputs every time.
			{ seed: 20261130, numRuns: 100 },
		);
	}, 120_000);
});

// ---- liveGateWaitRow (OTTR-1448): the stale pass's gate-wait guard ----------------

describe("liveGateWaitRow", () => {
	const now = 1_000_000_000;
	const row = (over: Partial<GateSlotQueueRow> = {}): GateSlotQueueRow => ({
		slotId: "host",
		project: "proj",
		task: "OTTR-1",
		turn: 7,
		class: "suite",
		mode: "poll",
		requestedAt: now - 60_000,
		claimedAt: null,
		...over,
	});
	const call = (
		view: GateSlotView | null,
		over: Record<string, unknown> = {},
	) =>
		liveGateWaitRow({
			view,
			project: "proj",
			task: "OTTR-1",
			openTurn: 7,
			now,
			...over,
		});

	test("the live bounded poll wait of this card's open turn matches", () => {
		expect(call({ holder: null, queue: [row()] })).toEqual(row());
	});

	test("an expired wait, a queue-mode row and an old turn never match", () => {
		expect(
			call({
				holder: null,
				queue: [row({ requestedAt: now - GATE_WAIT_BOUND_MS })],
			}),
		).toBeNull();
		expect(call({ holder: null, queue: [row({ mode: "queue" })] })).toBeNull();
		expect(call({ holder: null, queue: [row({ turn: 6 })] })).toBeNull();
	});

	test("another project's same-id card and a foreign row never match", () => {
		expect(
			call({ holder: null, queue: [row({ project: "other" })] }),
		).toBeNull();
		expect(call({ holder: null, queue: [row({ task: "OTTR-2" })] })).toBeNull();
	});

	test("a granted slot holds no row and an unreachable store never reads as a wait", () => {
		const holder = {
			project: "proj",
			task: "OTTR-1",
			turn: 7,
			class: "suite" as const,
			acquiredAt: now - 60_000,
		};
		expect(call({ holder, queue: [] })).toBeNull();
		expect(call(null)).toBeNull();
	});
});

describe("suite slot capacity (OTTR-1552)", () => {
	// Acceptance tests of docs/specs/full-suite-slot.md "Second suite slot
	// setting". They use only the pre-1552 APIs (kv set, acquire answers,
	// exact-identity releases), so the capacity assertions run red against the
	// one-holder store and green once the setting works.

	const threeTasks = async (p: ProjectStore, tag: string) => {
		const cards: { id: string }[] = [];
		const turns: { id: number }[] = [];
		for (const name of [`${tag} a`, `${tag} b`, `${tag} c`]) {
			const card = await p.createTask(name);
			cards.push(card);
			turns.push(await p.startTurn(card.id, "work", `${card.id} turn`, null));
		}
		return { cards, turns };
	};

	test("three overlapping suite acquires with two slots grant exactly two", async () => {
		const g = await openGlobal();
		const p = await openProject(`p-cap-${seq}`);
		const { cards, turns } = await threeTasks(p, "cap");
		await g.set("gate.suiteSlots", 2);
		const ops = opsFor(g, { proj: p });
		const results = await Promise.all([
			acquireGateSlot(
				ops,
				{
					project: "proj",
					task: cards[0]!.id,
					turn: turns[0]!.id,
					class: "suite",
				},
				0,
			),
			acquireGateSlot(
				ops,
				{
					project: "proj",
					task: cards[1]!.id,
					turn: turns[1]!.id,
					class: "suite",
				},
				0,
			),
			acquireGateSlot(
				ops,
				{
					project: "proj",
					task: cards[2]!.id,
					turn: turns[2]!.id,
					class: "suite",
				},
				0,
			),
		]);
		expect(results.filter((r) => r.status === "granted")).toHaveLength(2);
		expect(results.filter((r) => r.status === "queued")).toHaveLength(1);
	}, 30_000);

	test("a suite and a mutation run never hold the gate together, in each order", async () => {
		// Order 1: the suite arrives first.
		{
			const g = await openGlobal();
			const p = await openProject(`p-mix1-${seq}`);
			const a = await p.createTask("mix suite");
			const b = await p.createTask("mix mutation");
			const aTurn = await p.startTurn(a.id, "work", "a turn", null);
			const bTurn = await p.startTurn(b.id, "work", "b turn", null);
			await g.set("gate.suiteSlots", 2);
			expect(
				await g.gateSlotAcquire({
					project: "proj",
					task: a.id,
					turn: aTurn.id,
					class: "suite",
					now: 1_000,
				}),
			).toEqual({ status: "granted" });
			expect(
				await g.gateSlotAcquire({
					project: "proj",
					task: b.id,
					turn: bTurn.id,
					class: "mutation",
					now: 2_000,
				}),
			).toMatchObject({ status: "queued" });
			// The suite gate freed; the waiting mutation takes the whole gate.
			expect(await g.gateSlotRelease("proj", a.id, aTurn.id, 3_000)).toEqual({
				freed: true,
			});
			expect(
				await g.gateSlotAcquire({
					project: "proj",
					task: b.id,
					turn: bTurn.id,
					class: "mutation",
					now: 4_000,
				}),
			).toEqual({ status: "granted" });
			// While the mutation holds, a suite never grants, whatever the capacity.
			expect(
				await g.gateSlotAcquire({
					project: "proj",
					task: a.id,
					turn: aTurn.id,
					class: "suite",
					now: 5_000,
				}),
			).toMatchObject({ status: "queued" });
		}
		// Order 2: the mutation arrives first.
		{
			const g = await openGlobal();
			const p = await openProject(`p-mix2-${seq}`);
			const a = await p.createTask("mix suite");
			const b = await p.createTask("mix mutation");
			const aTurn = await p.startTurn(a.id, "work", "a turn", null);
			const bTurn = await p.startTurn(b.id, "work", "b turn", null);
			await g.set("gate.suiteSlots", 2);
			expect(
				await g.gateSlotAcquire({
					project: "proj",
					task: b.id,
					turn: bTurn.id,
					class: "mutation",
					now: 1_000,
				}),
			).toEqual({ status: "granted" });
			expect(
				await g.gateSlotAcquire({
					project: "proj",
					task: a.id,
					turn: aTurn.id,
					class: "suite",
					now: 2_000,
				}),
			).toMatchObject({ status: "queued" });
			expect(await g.gateSlotRelease("proj", b.id, bTurn.id, 3_000)).toEqual({
				freed: true,
			});
			expect(
				await g.gateSlotAcquire({
					project: "proj",
					task: a.id,
					turn: aTurn.id,
					class: "suite",
					now: 4_000,
				}),
			).toEqual({ status: "granted" });
		}
	}, 30_000);

	test("a release of one holder never frees another holder's slot", async () => {
		const g = await openGlobal();
		const p = await openProject(`p-two-${seq}`);
		const { cards, turns } = await threeTasks(p, "two");
		await g.set("gate.suiteSlots", 2);
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: cards[0]!.id,
				turn: turns[0]!.id,
				class: "suite",
				now: 1_000,
			}),
		).toEqual({ status: "granted" });
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: cards[1]!.id,
				turn: turns[1]!.id,
				class: "suite",
				now: 2_000,
			}),
		).toEqual({ status: "granted" });
		expect(
			await g.gateSlotRelease("proj", cards[0]!.id, turns[0]!.id, 3_000),
		).toEqual({ freed: true });
		// The second holder still holds: its own exact release still frees, and
		// a third suite fits the free capacity again.
		expect(
			await g.gateSlotRelease("proj", cards[1]!.id, turns[1]!.id, 4_000),
		).toEqual({ freed: true });
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: cards[2]!.id,
				turn: turns[2]!.id,
				class: "suite",
				now: 5_000,
			}),
		).toEqual({ status: "granted" });
	}, 30_000);

	test("a cancel release of one holder never frees another holder's slot", async () => {
		const g = await openGlobal();
		const p = await openProject(`p-cancel-${seq}`);
		const { cards, turns } = await threeTasks(p, "cancel");
		await g.set("gate.suiteSlots", 2);
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: cards[0]!.id,
				turn: turns[0]!.id,
				class: "suite",
				now: 1_000,
			}),
		).toEqual({ status: "granted" });
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: cards[1]!.id,
				turn: turns[1]!.id,
				class: "suite",
				now: 2_000,
			}),
		).toEqual({ status: "granted" });
		expect(
			await g.gateSlotReleaseHolderOfTask("proj", cards[0]!.id, 3_000),
		).toEqual({ freed: true });
		// The other holder keeps its slot through the cancel release.
		expect(
			await g.gateSlotRelease("proj", cards[1]!.id, turns[1]!.id, 4_000),
		).toEqual({ freed: true });
	}, 30_000);

	test("an expired claim never frees a holder", async () => {
		const g = await openGlobal();
		const p = await openProject(`p-claim-${seq}`);
		const { cards, turns } = await threeTasks(p, "claim");
		await g.set("gate.suiteSlots", 2);
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: cards[0]!.id,
				turn: turns[0]!.id,
				class: "suite",
				now: 1_000,
			}),
		).toEqual({ status: "granted" });
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: cards[1]!.id,
				turn: turns[1]!.id,
				class: "suite",
				now: 2_000,
			}),
		).toEqual({ status: "granted" });
		await g.gateSlotQueueStamp({
			project: "proj",
			task: cards[2]!.id,
			turn: turns[2]!.id,
			class: "suite",
			now: 3_000,
		});
		expect(await g.gateSlotClaimHead("proj", cards[2]!.id, 3_500)).toEqual({
			claimed: true,
		});
		expect(await g.gateSlotClaimExpire(10_000, 1_000)).toEqual([
			`proj/${cards[2]!.id}`,
		]);
		// Both holders keep their slots through the claim expiry.
		expect(
			await g.gateSlotRelease("proj", cards[0]!.id, turns[0]!.id, 11_000),
		).toEqual({ freed: true });
		expect(
			await g.gateSlotRelease("proj", cards[1]!.id, turns[1]!.id, 12_000),
		).toEqual({ freed: true });
	}, 30_000);

	test("the unset setting keeps today's single-holder behavior", async () => {
		const g = await openGlobal();
		const p = await openProject(`p-default-${seq}`);
		const { cards, turns } = await threeTasks(p, "default");
		const ops = opsFor(g, { proj: p });
		const results = await Promise.all([
			acquireGateSlot(
				ops,
				{
					project: "proj",
					task: cards[0]!.id,
					turn: turns[0]!.id,
					class: "suite",
				},
				0,
			),
			acquireGateSlot(
				ops,
				{
					project: "proj",
					task: cards[1]!.id,
					turn: turns[1]!.id,
					class: "suite",
				},
				0,
			),
			acquireGateSlot(
				ops,
				{
					project: "proj",
					task: cards[2]!.id,
					turn: turns[2]!.id,
					class: "suite",
				},
				0,
			),
		]);
		expect(results.filter((r) => r.status === "granted")).toHaveLength(1);
		expect(results.filter((r) => r.status === "queued")).toHaveLength(2);
	}, 30_000);

	test("the view keeps its two fields while the rows list carries every holder", async () => {
		const g = await openGlobal();
		const p = await openProject(`p-shape-${seq}`);
		const { cards, turns } = await threeTasks(p, "shape");
		await g.gateSlotSetSuiteSlots(2);
		expect(await g.gateSlotSuiteSlots()).toBe(2);
		await g.gateSlotAcquire({
			project: "proj",
			task: cards[0]!.id,
			turn: turns[0]!.id,
			class: "suite",
			now: 1_000,
		});
		await g.gateSlotAcquire({
			project: "proj",
			task: cards[1]!.id,
			turn: turns[1]!.id,
			class: "suite",
			now: 2_000,
		});
		const view = await g.gateSlotView();
		expect(Object.keys(view).sort()).toEqual(["holder", "queue"]);
		const rows = await g.gateSlotHolderRows();
		expect(rows).toHaveLength(2);
		expect(rows[0]).toMatchObject({ task: cards[0]!.id, class: "suite" });
		expect(view.holder).toMatchObject({ task: cards[0]!.id });
	}, 30_000);

	test("a suite holder's mutation re-request is refused with no write", async () => {
		const g = await openGlobal();
		const p = await openProject(`p-switch-${seq}`);
		const a = await p.createTask("switch a");
		const aTurn = await p.startTurn(a.id, "work", "a turn", null);
		const b = await p.createTask("switch b");
		const bTurn = await p.startTurn(b.id, "work", "b turn", null);
		await g.gateSlotAcquire({
			project: "proj",
			task: a.id,
			turn: aTurn.id,
			class: "suite",
			now: 1_000,
		});
		// OTTR-1699 operator decision: the holder's mutation re-request is
		// refused — no write: the row keeps class suite and no queue row
		// appears, so no holder ever queues behind itself.
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: a.id,
				turn: aTurn.id,
				class: "mutation",
				now: 2_000,
			}),
		).toEqual({ status: "refused", reason: GATE_SLOT_SUITE_HELD });
		const rows = await g.gateSlotHolderRows();
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ task: a.id, class: "suite" });
		expect((await g.gateSlotView()).queue).toHaveLength(0);
		// The refusal holds beside a peer too, still with no write.
		await g.gateSlotSetSuiteSlots(2);
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: b.id,
				turn: bTurn.id,
				class: "suite",
				now: 2_500,
			}),
		).toEqual({ status: "granted" });
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: a.id,
				turn: aTurn.id,
				class: "mutation",
				now: 3_000,
			}),
		).toEqual({ status: "refused", reason: GATE_SLOT_SUITE_HELD });
		expect((await g.gateSlotView()).queue).toHaveLength(0);
		// The tool's way: release, then acquire the mutation class — it queues
		// like any waiter while the peer holds a unit.
		expect(await g.gateSlotRelease("proj", a.id, aTurn.id, 3_500)).toEqual({
			freed: true,
		});
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: a.id,
				turn: aTurn.id,
				class: "mutation",
				now: 4_000,
			}),
		).toEqual({ status: "queued", position: 2 });
		// Cleanup: free the peer unit.
		expect(await g.gateSlotRelease("proj", b.id, bTurn.id, 4_500)).toEqual({
			freed: true,
		});
	}, 30_000);

	test("the queue pass hands a fitting head: it clears the hold and kicks the scheduler", async () => {
		const g = await openGlobal();
		const p = await openProject(`p-advance-${seq}`);
		const { cards, turns } = await threeTasks(p, "advance");
		const d = await p.createTask("advance d");
		const dTurn = await p.startTurn(d.id, "work", "d turn", null);
		await g.gateSlotSetSuiteSlots(2);
		// a holds a suite gate; b (suite), c (mutation), d (suite) queue behind it.
		await g.gateSlotAcquire({
			project: "proj",
			task: cards[0]!.id,
			turn: turns[0]!.id,
			class: "suite",
			now: 1_000,
		});
		await g.gateSlotQueueStamp({
			project: "proj",
			task: cards[1]!.id,
			turn: turns[1]!.id,
			class: "suite",
			now: 2_000,
		});
		await g.gateSlotQueueStamp({
			project: "proj",
			task: cards[2]!.id,
			turn: turns[2]!.id,
			class: "mutation",
			now: 3_000,
		});
		await g.gateSlotQueueStamp({
			project: "proj",
			task: d.id,
			turn: dTurn.id,
			class: "suite",
			now: 4_000,
		});
		await stampGateSlotHolds(opsFor(g, { proj: p }));
		// Every waiter carries its hold before the pass; the hand must clear the
		// handed card's hold and kick the scheduler, not only log the hand.
		const scheduleCalls: number[] = [];
		const log: string[] = [];
		await advanceGateSlotQueue(opsFor(g, { proj: p }, log, scheduleCalls));
		expect(log.join("\n")).toContain(`handed to proj/${cards[1]!.id}`);
		expect(scheduleCalls).toHaveLength(1);
		const handed = (await p.getTask(cards[1]!.id))!;
		// The hand clears the four hold fields; needsReason stays for the
		// scheduler's restart (the documented clear shape).
		expect(handed.holdUntil).toBeNull();
		expect(handed.holdKind).toBeNull();
		expect(handed.needsReason).toBe(
			"waiting for the host gate slot (position 2)",
		);
		// The non-handed waiters keep their holds.
		expect((await p.getTask(cards[2]!.id))!.holdUntil).not.toBeNull();
		expect((await p.getTask(d.id))!.holdUntil).not.toBeNull();
		// The handed card's own acquire takes its suite unit (the scheduler's
		// next step in production).
		await g.gateSlotAcquire({
			project: "proj",
			task: cards[1]!.id,
			turn: turns[1]!.id,
			class: "suite",
			now: 5_000,
		});
		// Both suite units are busy: nothing hands.
		log.length = 0;
		await advanceGateSlotQueue(opsFor(g, { proj: p }, log, scheduleCalls));
		expect(log.join("\n")).not.toContain("handed to");
		expect(scheduleCalls).toHaveLength(1);
		// The mutation head never passes a holder, whatever the capacity says.
		await g.gateSlotRelease("proj", cards[0]!.id, turns[0]!.id, 6_000);
		log.length = 0;
		await advanceGateSlotQueue(opsFor(g, { proj: p }, log, scheduleCalls));
		expect(log.join("\n")).not.toContain("handed to");
		expect(scheduleCalls).toHaveLength(1);
		expect((await p.getTask(cards[2]!.id))!.holdUntil).not.toBeNull();
		// With the gate fully free, the mutation head takes the whole gate.
		await g.gateSlotRelease("proj", cards[1]!.id, turns[1]!.id, 7_000);
		log.length = 0;
		await advanceGateSlotQueue(opsFor(g, { proj: p }, log, scheduleCalls));
		expect(log.join("\n")).toContain(`handed to proj/${cards[2]!.id}`);
		expect(log.join("\n")).not.toContain(`handed to proj/${d.id}`);
		expect(scheduleCalls).toHaveLength(2);
		expect((await p.getTask(cards[2]!.id))!.holdUntil).toBeNull();
		expect((await p.getTask(d.id))!.holdUntil).not.toBeNull();
	}, 30_000);

	test("a claimed head holds the queue until it acquires or loses its claim", async () => {
		const g = await openGlobal();
		const p = await openProject(`p-claimed-${seq}`);
		const { cards, turns } = await threeTasks(p, "claimed");
		await g.gateSlotSetSuiteSlots(2);
		await g.gateSlotAcquire({
			project: "proj",
			task: cards[0]!.id,
			turn: turns[0]!.id,
			class: "suite",
			now: 1_000,
		});
		await g.gateSlotQueueStamp({
			project: "proj",
			task: cards[1]!.id,
			turn: turns[1]!.id,
			class: "suite",
			now: 2_000,
		});
		const scheduleCalls: number[] = [];
		const log: string[] = [];
		// The first hand claims the head.
		await advanceGateSlotQueue(opsFor(g, { proj: p }, log, scheduleCalls));
		expect(scheduleCalls).toHaveLength(1);
		let view = await g.gateSlotView();
		expect(view.queue[0]).toMatchObject({
			task: cards[1]!.id,
			claimedAt: expect.anything(),
		});
		// The next row queues behind the claim: the second slot stays reserved
		// for the in-flight head, so a slow start delays the next hand instead
		// of over-granting it.
		await g.gateSlotQueueStamp({
			project: "proj",
			task: cards[2]!.id,
			turn: turns[2]!.id,
			class: "suite",
			now: 3_000,
		});
		log.length = 0;
		await advanceGateSlotQueue(opsFor(g, { proj: p }, log, scheduleCalls));
		expect(log.join("\n")).not.toContain("handed to");
		expect(scheduleCalls).toHaveLength(1);
		view = await g.gateSlotView();
		expect(view.queue[1]).toMatchObject({
			task: cards[2]!.id,
			claimedAt: null,
		});
		// The claimed head's own acquire grants through the head rule, and the
		// next pass hands the follower.
		await g.gateSlotAcquire({
			project: "proj",
			task: cards[1]!.id,
			turn: turns[1]!.id,
			class: "suite",
			now: 4_000,
		});
		await g.gateSlotRelease("proj", cards[0]!.id, turns[0]!.id, 5_000);
		log.length = 0;
		await advanceGateSlotQueue(opsFor(g, { proj: p }, log, scheduleCalls));
		expect(log.join("\n")).toContain(`handed to proj/${cards[2]!.id}`);
		expect(scheduleCalls).toHaveLength(2);
	}, 30_000);

	test("a different-class re-acquire of a suite holder is refused", async () => {
		const g = await openGlobal();
		const p = await openProject(`p-keep-${seq}`);
		const x = await p.createTask("keep x");
		const xTurn = await p.startTurn(x.id, "work", "x turn", null);
		const c = await p.createTask("keep c");
		const cTurn = await p.startTurn(c.id, "work", "c turn", null);
		// One suite slot: x holds it, and c's row is the queue head.
		await g.gateSlotAcquire({
			project: "proj",
			task: x.id,
			turn: xTurn.id,
			class: "suite",
			now: 1_000,
		});
		await g.gateSlotQueueStamp({
			project: "proj",
			task: c.id,
			turn: cTurn.id,
			class: "suite",
			now: 2_000,
		});
		// OTTR-1699 operator decision: the mutation re-request is refused with
		// no write — the held row keeps class suite and c's head row stays
		// exactly as it was.
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: x.id,
				turn: xTurn.id,
				class: "mutation",
				now: 3_000,
			}),
		).toEqual({ status: "refused", reason: GATE_SLOT_SUITE_HELD });
		const rows = await g.gateSlotHolderRows();
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ task: x.id, class: "suite" });
		// The queued head is untouched.
		const view = await g.gateSlotView();
		expect(view.queue).toHaveLength(1);
		expect(view.queue[0]).toMatchObject({ task: c.id, turn: cTurn.id });
		// The held row still releases exactly, and c waits behind nothing new.
		expect(await g.gateSlotRelease("proj", x.id, xTurn.id, 4_000)).toEqual({
			freed: true,
		});
	}, 30_000);

	test("the mutation holder's queued switch never frees the exclusive gate", async () => {
		const g = await openGlobal();
		const p = await openProject(`p-switchq-${seq}`);
		const x = await p.createTask("switch x");
		const xTurn = await p.startTurn(x.id, "work", "x turn", null);
		const c = await p.createTask("switch c");
		const cTurn = await p.startTurn(c.id, "work", "c turn", null);
		await g.gateSlotSetSuiteSlots(2);
		await g.gateSlotAcquire({
			project: "proj",
			task: x.id,
			turn: xTurn.id,
			class: "mutation",
			now: 1_000,
		});
		await g.gateSlotQueueStamp({
			project: "proj",
			task: c.id,
			turn: cTurn.id,
			class: "suite",
			now: 2_000,
		});
		// The base contract (send-back 3): x's suite request is granted with
		// the MUTATION row kept — no downgrade swap, so the waiting suite can
		// never start beside the exclusive run. The tool releases and
		// re-acquires to actually switch.
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: x.id,
				turn: xTurn.id,
				class: "suite",
				now: 3_000,
			}),
		).toEqual({ status: "granted" });
		const rows = await g.gateSlotHolderRows();
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ task: x.id, class: "mutation" });
		// The waiting suite stays blocked while the mutation holds.
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: c.id,
				turn: cTurn.id,
				class: "suite",
				now: 4_000,
			}),
		).toMatchObject({ status: "queued" });
		// After the mutation releases, the queued suite head takes its unit.
		expect(await g.gateSlotRelease("proj", x.id, xTurn.id, 5_000)).toEqual({
			freed: true,
		});
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: c.id,
				turn: cTurn.id,
				class: "suite",
				now: 6_000,
			}),
		).toEqual({ status: "granted" });
	}, 30_000);

	test("a suite holder's mutation re-request is refused beside a peer and queues after its release", async () => {
		// OTTR-1699 operator decision: the refusal replaces the in-place
		// switch, so a mutation run can never start beside a suite, a holder
		// can never queue behind itself, and no class-changed row can race a
		// claim (blockers stale-turn-queue-delete, queue-claim-race,
		// stale-upgrade-waiter, upgrade-standoff).
		const g = await openGlobal();
		const p = await openProject(`p-switch2-${seq}`);
		const a = await p.createTask("switch two a");
		const aTurn = await p.startTurn(a.id, "work", "a turn", null);
		const b = await p.createTask("switch two b");
		const bTurn = await p.startTurn(b.id, "work", "b turn", null);
		const c = await p.createTask("switch two c");
		const cTurn = await p.startTurn(c.id, "work", "c turn", null);
		await g.gateSlotSetSuiteSlots(2);
		// Two suites hold both units; A's mutation re-request is refused.
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: a.id,
				turn: aTurn.id,
				class: "suite",
				now: 1_000,
			}),
		).toEqual({ status: "granted" });
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: b.id,
				turn: bTurn.id,
				class: "suite",
				now: 2_000,
			}),
		).toEqual({ status: "granted" });
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: a.id,
				turn: aTurn.id,
				class: "mutation",
				now: 3_000,
			}),
		).toEqual({ status: "refused", reason: GATE_SLOT_SUITE_HELD });
		// No write happened: both rows keep class suite, the queue stays empty.
		const rows = await g.gateSlotHolderRows();
		expect(rows).toHaveLength(2);
		expect(rows[0]).toMatchObject({ task: a.id, class: "suite" });
		expect(rows[1]).toMatchObject({ task: b.id, class: "suite" });
		expect((await g.gateSlotView()).queue).toHaveLength(0);
		// B releases; A still holds its suite unit: refused again.
		expect(await g.gateSlotRelease("proj", b.id, bTurn.id, 4_000)).toEqual({
			freed: true,
		});
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: a.id,
				turn: aTurn.id,
				class: "mutation",
				now: 5_000,
			}),
		).toEqual({ status: "refused", reason: GATE_SLOT_SUITE_HELD });
		// A releases and re-acquires the mutation class: the gate is empty, so
		// the mutation grants, and a new suite queues behind it.
		expect(await g.gateSlotRelease("proj", a.id, aTurn.id, 5_500)).toEqual({
			freed: true,
		});
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: a.id,
				turn: aTurn.id,
				class: "mutation",
				now: 6_000,
			}),
		).toEqual({ status: "granted" });
		const after = await g.gateSlotHolderRows();
		expect(after).toHaveLength(1);
		expect(after[0]).toMatchObject({
			task: a.id,
			turn: aTurn.id,
			class: "mutation",
		});
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: c.id,
				turn: cTurn.id,
				class: "suite",
				now: 6_500,
			}),
		).toEqual({ status: "queued", position: 2 });
		const view = await g.gateSlotView();
		expect(view.queue.map((r) => r.task)).toEqual([c.id]);
	}, 30_000);

	test("an old turn's acquire cannot grant beside its replacement's slot", async () => {
		const g = await openGlobal();
		const p = await openProject(`p-stale-${seq}`);
		const a = await p.createTask("stale a");
		const oldTurn = await p.startTurn(a.id, "work", "old turn", null);
		const liveTurn = await p.startTurn(a.id, "work", "live turn", null);
		await g.gateSlotSetSuiteSlots(2);
		// The replacement holds a suite unit; the old turn's acquire resumes
		// after that grant.
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: a.id,
				turn: liveTurn.id,
				class: "suite",
				now: 1_000,
			}),
		).toEqual({ status: "granted" });
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: a.id,
				turn: oldTurn.id,
				class: "suite",
				now: 2_000,
			}),
		).toMatchObject({ status: "queued" });
		// Exactly one holder row: the live turn's.
		const rows = await g.gateSlotHolderRows();
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ task: a.id, turn: liveTurn.id });
		// The queue sibling: while the replacement still holds, a stale queue row
		// of the replaced turn is swept, so the queue pass never claims it.
		await g.gateSlotQueueStamp({
			project: "proj",
			task: a.id,
			turn: oldTurn.id,
			class: "suite",
			now: 3_000,
		});
		const scheduleCalls: number[] = [];
		const log: string[] = [];
		await advanceGateSlotQueue(opsFor(g, { proj: p }, log, scheduleCalls));
		const after = await g.gateSlotView();
		expect(after.queue).toHaveLength(0);
		expect(log.join("\n")).not.toContain("handed to");
	}, 30_000);

	test("the guarded claim re-checks capacity and class at claim time", async () => {
		const g = await openGlobal();
		const p = await openProject(`p-claimfit-${seq}`);
		const x = await p.createTask("claim x");
		const xTurn = await p.startTurn(x.id, "work", "x turn", null);
		const c = await p.createTask("claim c");
		const cTurn = await p.startTurn(c.id, "work", "c turn", null);
		// One slot, x holds it: an unclaimed suite head must not claim, even
		// though the pass's pre-check may have read a free unit earlier.
		await g.gateSlotAcquire({
			project: "proj",
			task: x.id,
			turn: xTurn.id,
			class: "suite",
			now: 1_000,
		});
		await g.gateSlotQueueStamp({
			project: "proj",
			task: c.id,
			turn: cTurn.id,
			class: "suite",
			now: 2_000,
		});
		expect(
			await g.gateSlotClaimHead("proj", c.id, 3_000, {
				expectClass: "suite",
			}),
		).toEqual({ claimed: false });
		let view = await g.gateSlotView();
		expect(view.queue[0]).toMatchObject({ task: c.id, claimedAt: null });
		// The happy path: with a free unit the same claim succeeds.
		await g.gateSlotSetSuiteSlots(2);
		expect(
			await g.gateSlotClaimHead("proj", c.id, 4_000, {
				expectClass: "suite",
			}),
		).toEqual({ claimed: true });
		view = await g.gateSlotView();
		expect(view.queue[0]).toMatchObject({
			task: c.id,
			claimedAt: expect.anything(),
		});
		// The class check's own binding lives in the isolated test below: here a
		// class-changed row behind a claimed head is refused before the class
		// check even runs (the head-identity rule fires first), so this test
		// alone cannot bind it.
	}, 30_000);

	test("the guarded claim binds the row's class, not only the capacity fit", async () => {
		const g = await openGlobal();
		const p = await openProject(`p-classbind-${seq}`);
		const d = await p.createTask("bind d");
		const dTurn = await p.startTurn(d.id, "work", "d turn", null);
		await g.gateSlotSetSuiteSlots(2);
		// The row is the SOLE head and the gate is fully free: every capacity
		// and head rule passes, so only the class check can refuse this claim.
		// Without the class check the claim would succeed and hand a mutation
		// row to a suite dispatch.
		await g.gateSlotQueueStamp({
			project: "proj",
			task: d.id,
			turn: dTurn.id,
			class: "mutation",
			now: 1_000,
		});
		expect(
			await g.gateSlotClaimHead("proj", d.id, 2_000, {
				expectClass: "suite",
			}),
		).toEqual({ claimed: false });
		let view = await g.gateSlotView();
		expect(view.queue[0]).toMatchObject({ task: d.id, claimedAt: null });
		// The same claim with the row's real class succeeds: the refusal above
		// comes from the class check alone.
		expect(
			await g.gateSlotClaimHead("proj", d.id, 3_000, {
				expectClass: "mutation",
			}),
		).toEqual({ claimed: true });
		view = await g.gateSlotView();
		expect(view.queue[0]).toMatchObject({
			task: d.id,
			claimedAt: expect.anything(),
		});
	}, 30_000);

	test("a mutation holder never downgrades to suite: the row stays and the gate stays exclusive", async () => {
		const g = await openGlobal();
		const p = await openProject(`p-nodown-${seq}`);
		const x = await p.createTask("nodown x");
		const xTurn = await p.startTurn(x.id, "work", "x turn", null);
		const y = await p.createTask("nodown y");
		const yTurn = await p.startTurn(y.id, "work", "y turn", null);
		await g.gateSlotSetSuiteSlots(2);
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: x.id,
				turn: xTurn.id,
				class: "mutation",
				now: 1_000,
			}),
		).toEqual({ status: "granted" });
		// The EMPTY queue: no swap happens even here (send-back 3: the holder's
		// re-acquire never changes its row; the base answered granted and kept
		// the row, and a downgrade would let a second suite start beside the
		// still-running exclusive run). The answer is granted; the row is not.
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: x.id,
				turn: xTurn.id,
				class: "suite",
				now: 2_000,
			}),
		).toEqual({ status: "granted" });
		const rows = await g.gateSlotHolderRows();
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ task: x.id, class: "mutation" });
		// The exclusivity holds: a fresh suite cannot start beside it.
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: y.id,
				turn: yTurn.id,
				class: "suite",
				now: 3_000,
			}),
		).toMatchObject({ status: "queued" });
		// The release frees the row and the queued suite head takes its unit.
		expect(await g.gateSlotRelease("proj", x.id, xTurn.id, 4_000)).toEqual({
			freed: true,
		});
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: y.id,
				turn: yTurn.id,
				class: "suite",
				now: 5_000,
			}),
		).toEqual({ status: "granted" });
	}, 30_000);

	test("a replacement queues FIFO and never takes its predecessor's slot ahead of a mutation head", async () => {
		const g = await openGlobal();
		const p = await openProject(`p-fifo-repl-${seq}`);
		const a = await p.createTask("fifo a");
		const oldTurn = await p.startTurn(a.id, "work", "old turn", null);
		const liveTurn = await p.startTurn(a.id, "work", "live turn", null);
		const m = await p.createTask("fifo m");
		const mTurn = await p.startTurn(m.id, "work", "m turn", null);
		await g.gateSlotSetSuiteSlots(2);
		// The predecessor holds a suite unit; a mutation card is the queue head.
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: a.id,
				turn: oldTurn.id,
				class: "suite",
				now: 1_000,
			}),
		).toEqual({ status: "granted" });
		await g.gateSlotQueueStamp({
			project: "proj",
			task: m.id,
			turn: mTurn.id,
			class: "mutation",
			now: 2_000,
		});
		// Send-back 3: no displacement. The replacement must NOT grant through
		// its predecessor's row (that would jump the mutation head and hand the
		// replacement a fresh start); it queues like any waiter.
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: a.id,
				turn: liveTurn.id,
				class: "suite",
				now: 3_000,
			}),
		).toEqual({ status: "queued", position: 3 });
		const rows = await g.gateSlotHolderRows();
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ task: a.id, turn: oldTurn.id });
		// The predecessor's release frees its own row only; the mutation head
		// still rules the queue, so the replacement stays queued behind it.
		expect(await g.gateSlotRelease("proj", a.id, oldTurn.id, 4_000)).toEqual({
			freed: true,
		});
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: a.id,
				turn: liveTurn.id,
				class: "suite",
				now: 5_000,
			}),
		).toEqual({ status: "queued", position: 2 });
		// The mutation head grants first, exactly as the FIFO order promises.
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: m.id,
				turn: mTurn.id,
				class: "mutation",
				now: 6_000,
			}),
		).toEqual({ status: "granted" });
	}, 30_000);

	test("a delayed mid-turn acquire cannot bypass the queue head or the stale-head guard", async () => {
		const g = await openGlobal();
		const p = await openProject(`p-fifo-delay-${seq}`);
		// Three turns of ONE card — the production shape of a delayed acquire:
		// a card restarts, the replacement turn queues, the dead predecessor's
		// acquire arrives late. Turn ids are per-card autoincrements, so the
		// queue's per-task key keeps exactly one row for the card.
		const card = await p.createTask("delay card");
		const t1 = await p.startTurn(card.id, "work", "t1", null);
		const t2 = await p.startTurn(card.id, "work", "t2", null);
		const t3 = await p.startTurn(card.id, "work", "t3", null);
		await g.gateSlotSetSuiteSlots(2);
		// Turn 1 holds; turn 3's row is the queue head; the delayed turn-2
		// acquire arrives (send-back 3 blocker: it must not displace turn 1's
		// row or destroy turn 3's reservation).
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: card.id,
				turn: t1.id,
				class: "suite",
				now: 1_000,
			}),
		).toEqual({ status: "granted" });
		await g.gateSlotQueueStamp({
			project: "proj",
			task: card.id,
			turn: t3.id,
			class: "suite",
			now: 2_000,
		});
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: card.id,
				turn: t2.id,
				class: "suite",
				now: 3_000,
			}),
		).toEqual({ status: "queued", position: 2 });
		// Turn 3's reservation is intact: same requestedAt place, same turn.
		// The late acquire wrote nothing — the upsert's forward-only refresh
		// refused the lower turn, and the own-head stale guard refused the
		// grant through the card's own newer head row.
		const view = await g.gateSlotView();
		expect(view.queue).toHaveLength(1);
		expect(view.queue[0]).toMatchObject({ task: card.id, turn: t3.id });
		expect(view.holder).toMatchObject({ task: card.id, turn: t1.id });
		// Turn 1 releases; the head (turn 3) grants before turn 2.
		expect(await g.gateSlotRelease("proj", card.id, t1.id, 4_000)).toEqual({
			freed: true,
		});
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: card.id,
				turn: t3.id,
				class: "suite",
				now: 5_000,
			}),
		).toEqual({ status: "granted" });
		// Turn 2 is the card's dead predecessor now, so the stale-turn guard
		// answers queued without a row write: a predecessor never takes a
		// unit beside its live replacement.
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: card.id,
				turn: t2.id,
				class: "suite",
				now: 6_000,
			}),
		).toEqual({ status: "queued", position: 2 });
		const view2 = await g.gateSlotView();
		expect(view2.queue).toHaveLength(0);
		expect(view2.holder).toMatchObject({ task: card.id, turn: t3.id });
	}, 30_000);

	test("a queued answer counts every holder raw, matching the board stamp", async () => {
		const g = await openGlobal();
		const p = await openProject(`p-rawrank-${seq}`);
		const a = await p.createTask("raw a");
		const aTurn = await p.startTurn(a.id, "work", "a turn", null);
		const b = await p.createTask("raw b");
		const bTurn = await p.startTurn(b.id, "work", "b turn", null);
		const w = await p.createTask("raw w");
		const wTurn = await p.startTurn(w.id, "work", "w turn", null);
		const aLive = await p.startTurn(a.id, "work", "a live turn", null);
		await g.gateSlotSetSuiteSlots(2);
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: a.id,
				turn: aTurn.id,
				class: "suite",
				now: 1_000,
			}),
		).toEqual({ status: "granted" });
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: b.id,
				turn: bTurn.id,
				class: "suite",
				now: 2_000,
			}),
		).toEqual({ status: "granted" });
		await g.gateSlotQueueStamp({
			project: "proj",
			task: w.id,
			turn: wTurn.id,
			class: "suite",
			now: 3_000,
		});
		// Two suite holders, a stamped waiter, then the replacement of holder a
		// asks for a mutation run: the rank counts BOTH holders (the dead
		// predecessor included), so the answer matches the board stamp's count
		// (send-back 3: no filtered working set).
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: a.id,
				turn: aLive.id,
				class: "mutation",
				now: 4_000,
			}),
		).toEqual({ status: "queued", position: 4 });
	}, 30_000);

	test("the capacity change refuses while a queue claim is in flight", async () => {
		const g = await openGlobal();
		const p = await openProject(`p-setguard-${seq}`);
		const a = await p.createTask("guard a");
		const aTurn = await p.startTurn(a.id, "work", "a turn", null);
		const b = await p.createTask("guard b");
		const bTurn = await p.startTurn(b.id, "work", "b turn", null);
		await g.gateSlotSetSuiteSlots(2);
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: a.id,
				turn: aTurn.id,
				class: "suite",
				now: 1_000,
			}),
		).toEqual({ status: "granted" });
		await g.gateSlotQueueStamp({
			project: "proj",
			task: b.id,
			turn: bTurn.id,
			class: "suite",
			now: 2_000,
		});
		// A claim commits: the pass is between the claim and the hold clear,
		// and a capacity write in that window could start a card that cannot
		// acquire (send-back 3: the window must have no capacity write).
		expect(
			await g.gateSlotClaimHead("proj", b.id, 3_000, {
				expectClass: "suite",
			}),
		).toEqual({ claimed: true });
		expect(g.gateSlotSetSuiteSlots(1)).rejects.toThrow(
			"a gate-slot queue claim is in flight",
		);
		// The head's acquire clears the claim (it deletes its own row on the
		// grant), and the capacity change succeeds then.
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: b.id,
				turn: bTurn.id,
				class: "suite",
				now: 4_000,
			}),
		).toEqual({ status: "granted" });
		await g.gateSlotSetSuiteSlots(1);
		const rows = await g.gateSlotHolderRows();
		expect(rows).toHaveLength(2);
	}, 30_000);

	test("the holder read waits for the store queue and never sees a swap's gap", async () => {
		const g = await openGlobal();
		const p = await openProject(`p-holdread-${seq}`);
		const x = await p.createTask("holdread x");
		const xTurn = await p.startTurn(x.id, "work", "x turn", null);
		expect(
			await g.gateSlotAcquire({
				project: "proj",
				task: x.id,
				turn: xTurn.id,
				class: "suite",
				now: 1_000,
			}),
		).toEqual({ status: "granted" });
		const c = await p.createTask("holdread c");
		const cTurn = await p.startTurn(c.id, "work", "c turn", null);
		await g.gateSlotSetSuiteSlots(2);
		await g.gateSlotQueueStamp({
			project: "proj",
			task: c.id,
			turn: cTurn.id,
			class: "suite",
			now: 2_000,
		});
		// Gate the grant's queue-row DELETE: with the old raw read,
		// gateSlotHolderRows slipped into the DELETE-to-INSERT gap of the grant
		// transaction and observed a gate with neither the old queue row nor
		// the new holder. The read is issued while the DELETE is still gated,
		// so on the queue it can only run after the whole transaction; the raw
		// read ran immediately and observed the pre-state.
		const db = (g as unknown as { db: GateDbProbe }).db;
		const origRun = db.run.bind(db);
		const { promise: gate, resolve: openGate } = Promise.withResolvers<void>();
		let gated = false;
		db.run = (...args: Parameters<typeof origRun>) => {
			const [sql] = args;
			if (
				typeof sql === "string" &&
				sql.includes("DELETE FROM gate_slot_queue") &&
				!gated
			) {
				gated = true;
				return gate.then(() => origRun(...args));
			}
			return origRun(...args);
		};
		try {
			const acquireP = g.gateSlotAcquire({
				project: "proj",
				task: c.id,
				turn: cTurn.id,
				class: "suite",
				now: 3_000,
			});
			const read = g.gateSlotHolderRows();
			openGate();
			const [acquired, rows] = await Promise.all([acquireP, read]);
			expect(acquired).toEqual({ status: "granted" });
			// The read observed the POST state: c's holder row is present, not
			// the gap.
			expect(
				rows.some(
					(h) => h.project === "proj" && h.task === c.id && h.class === "suite",
				),
			).toBe(true);
		} finally {
			db.run = origRun;
		}
	}, 30_000);

	/** The store's private bun:sqlite handle: the probe gates one DELETE to
	 * create the interleaving window no public API exposes. */
	type GateDbProbe = { run: (sql: string) => unknown };

	test("the pass re-checks fit before it clears a claimed hold", async () => {
		const g = await openGlobal();
		const p = await openProject(`p-refit-${seq}`);
		const a = await p.createTask("refit a");
		const aTurn = await p.startTurn(a.id, "work", "a turn", null);
		const b = await p.createTask("refit b");
		const bTurn = await p.startTurn(b.id, "work", "b turn", null);
		await g.gateSlotSetSuiteSlots(2);
		await g.gateSlotAcquire({
			project: "proj",
			task: a.id,
			turn: aTurn.id,
			class: "suite",
			now: 1_000,
		});
		await g.gateSlotQueueStamp({
			project: "proj",
			task: b.id,
			turn: bTurn.id,
			class: "suite",
			now: 2_000,
		});
		await p.updateTask(b.id, {
			holdKind: "gate-slot",
			holdUntil: 9_000,
			needsReason: `${GATE_SLOT_WAIT} position=2`,
		});
		// The capacity drops BEFORE the pass: the claim's guarded mode verifies
		// holders and capacity inside its own transaction and refuses, so the
		// pass returns before the hold clear and nothing dispatches
		// (send-back 3: the claim transaction is the authorization; there is no
		// separate fit read to race, and a change during claim-to-clear is
		// impossible because gateSlotSetSuiteSlots refuses while a claim is in
		// flight — see the capacity-refusal test above).
		await g.gateSlotSetSuiteSlots(1);
		const log: string[] = [];
		const scheduleCalls: number[] = [];
		await advanceGateSlotQueue(opsFor(g, { proj: p }, log, scheduleCalls));
		expect(scheduleCalls).toHaveLength(0);
		expect((await p.getTask(b.id))!.holdUntil).not.toBeNull();
		expect((await p.getTask(b.id))!.holdKind).toBe("gate-slot");
		// A later pass at the lowered capacity keeps refusing.
		await advanceGateSlotQueue(opsFor(g, { proj: p }, log, scheduleCalls));
		expect(log.join("\n")).not.toContain("handed to");
		expect(scheduleCalls).toHaveLength(0);
		expect((await p.getTask(b.id))!.holdUntil).not.toBeNull();
	}, 30_000);

	test("the drain estimate simulates the ordered work ahead for every mix", async () => {
		const g = await openGlobal();
		// The operator decision's examples at minute scale: suite mean
		// 780_000 (13 min), mutation mean 3_600_000 (60 min), recorded through
		// two real released gates of the store.
		const p = await openProject(`p-drain-sim-${seq}`);
		const holder = await p.createTask("sim holder");
		const holderTurn = await p.startTurn(
			holder.id,
			"work",
			"holder turn",
			null,
		);
		await g.gateSlotAcquire({
			project: "proj",
			task: holder.id,
			turn: holderTurn.id,
			class: "suite",
			now: 1_000,
		});
		await releaseGateSlotForTask(
			opsFor(g, { proj: p }, [], [], () => 1_000 + 780_000),
			"proj",
			holder.id,
			holderTurn.id,
		);
		await g.gateSlotAcquire({
			project: "proj",
			task: holder.id,
			turn: holderTurn.id,
			class: "mutation",
			now: 2_000,
		});
		await releaseGateSlotForTask(
			opsFor(g, { proj: p }, [], [], () => 2_000 + 3_600_000),
			"proj",
			holder.id,
			holderTurn.id,
		);
		// Two units, holders [suite, suite], waiting suite: 13.
		expect(gateDrainEstimateMs(g, "suite", ["suite", "suite"], 2)).toBe(
			780_000,
		);
		// Two units, holder suite, queue before [mutation, suite], waiting
		// mutation: 13 + 60 + 13 = 86.
		expect(
			gateDrainEstimateMs(g, "mutation", ["suite", "mutation", "suite"], 2),
		).toBe(780_000 + 3_600_000 + 780_000);
		// One unit, holder mutation, waiting suite: 60.
		expect(gateDrainEstimateMs(g, "suite", ["mutation"], 1)).toBe(3_600_000);
		// The same work read by a waiting suite: the first unit frees at 73.
		expect(
			gateDrainEstimateMs(g, "suite", ["suite", "mutation", "suite"], 2),
		).toBe(780_000 + 3_600_000);
		// Both means are recorded in this store, and each entry prices at its
		// own class: two mutation entries read two mutation means — the suite
		// mean (780_000) never prices a mutation entry.
		expect(gateDrainEstimateMs(g, "suite", ["mutation", "mutation"], 2)).toBe(
			2 * 3_600_000,
		);
		// One unit serializes every class: two suites (13 each) then one
		// mutation (60) — the waiting suite starts after all three.
		expect(
			gateDrainEstimateMs(g, "suite", ["suite", "suite", "mutation"], 1),
		).toBe(2 * 780_000 + 3_600_000);
		// An empty ahead starts at once.
		expect(gateDrainEstimateMs(g, "suite", [], 2)).toBe(0);
	}, 30_000);

	test("the hold stamp counts every holder in the position", async () => {
		const g = await openGlobal();
		const p = await openProject(`p-stamp2-${seq}`);
		const { cards, turns } = await threeTasks(p, "stamp");
		await g.gateSlotSetSuiteSlots(2);
		await g.gateSlotAcquire({
			project: "proj",
			task: cards[0]!.id,
			turn: turns[0]!.id,
			class: "suite",
			now: 1_000,
		});
		await g.gateSlotAcquire({
			project: "proj",
			task: cards[1]!.id,
			turn: turns[1]!.id,
			class: "suite",
			now: 2_000,
		});
		await g.gateSlotQueueStamp({
			project: "proj",
			task: cards[2]!.id,
			turn: turns[2]!.id,
			class: "suite",
			now: 3_000,
		});
		await stampGateSlotHolds(opsFor(g, { proj: p }));
		const held = await p.getTask(cards[2]!.id);
		expect(held?.needsReason).toBe(
			"waiting for the host gate slot (position 3)",
		);
	}, 30_000);

	test("a pre-1552 database rebuilds with its holder and queue carried", async () => {
		const dir = join(root, `legacy-${seq++}`);
		mkdirSync(join(dir, ".tasks"), { recursive: true });
		const dbPath = join(dir, ".tasks", "tracker.db");
		const raw = new Database(dbPath);
		raw.exec("CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
		raw.exec(
			"CREATE TABLE gate_slots (id TEXT PRIMARY KEY, holder_project TEXT, holder_task TEXT, holder_turn INTEGER, holder_class TEXT, acquired_at INTEGER, updated_at INTEGER NOT NULL)",
		);
		raw.exec(
			"CREATE TABLE gate_slot_queue (slot_id TEXT NOT NULL, project TEXT NOT NULL, task_id TEXT NOT NULL, turn INTEGER NOT NULL, class TEXT NOT NULL, mode TEXT NOT NULL, requested_at INTEGER NOT NULL, claimed_at INTEGER, PRIMARY KEY (slot_id, project, task_id))",
		);
		raw.run("INSERT INTO gate_slots VALUES (?, ?, ?, ?, ?, ?, ?)", [
			"host",
			"proj",
			"OTTR-1",
			7,
			"suite",
			1_000,
			1_000,
		]);
		raw.run("INSERT INTO gate_slot_queue VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [
			"host",
			"proj",
			"OTTR-2",
			8,
			"suite",
			"queue",
			500,
			null,
		]);
		raw.close();
		const g = await GlobalStore.open(dir);
		opened.push(g);
		const rows = await g.gateSlotHolderRows();
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			project: "proj",
			task: "OTTR-1",
			turn: 7,
			class: "suite",
		});
		const view = await g.gateSlotView();
		expect(view.holder).toMatchObject({ task: "OTTR-1" });
		expect(view.queue).toHaveLength(1);
		expect(view.queue[0]).toMatchObject({ task: "OTTR-2", mode: "queue" });
	}, 30_000);
});

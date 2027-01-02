// How well a project can move (docs/specs/project-supervisor.md, part 1): its longest
// chain of open dependencies, the cards that can start, and the one dependency that costs
// the most time. Pure; the board calls it only when its input changed.
import { median } from "./perf.ts";
import { isRetro, isReview } from "./scheduler.ts";
import type { ProjectHealth, Task } from "./types.ts";

/** One open card: whether it waits for a start, and the dependencies that are still open. */
export interface HealthCard {
	id: string;
	queued: boolean;
	dependsOn: readonly string[];
	/** How many of them carry no reason (Task.dependsWhy). */
	unexplained: number;
}

/** The card time while fewer than MIN_DONE done cards carry one. */
const DEFAULT_HOURS = 6;
const MIN_DONE = 5;
const LAST_DONE = 30;
/** A dependency that costs less than this is not worth a line. */
const MIN_SAVED_HOURS = 4;
const HOUR_MS = 3_600_000;

/** True for the cards that count: no supervisor, review, release or retro card. */
export function countsForHealth(
	t: Pick<Task, "kind" | "releaseVersion">,
): boolean {
	return (
		t.kind !== "supervisor" &&
		!isReview(t) &&
		t.kind !== "pr_review" &&
		!isRetro(t)
	);
}

/** The median hours from the first turn to done of the last 30 done cards. */
export function hoursPerCard(
	done: readonly { firstTurnAt: number; doneAt: number }[],
): number {
	const last = [...done].sort((a, b) => b.doneAt - a.doneAt);
	if (last.length < MIN_DONE) return DEFAULT_HOURS;
	const ms = median(
		last.slice(0, LAST_DONE).map((d) => d.doneAt - d.firstTurnAt),
	);
	return (ms ?? 0) / HOUR_MS;
}

/**
 * The health of one project, or null without an open dependency. `dependsOn` holds open
 * dependencies only. An id that names no card of the list is a card outside the project's
 * own work (another project, the backlog): it has a chain length of 1, takes one card time,
 * and uses no place of this project.
 */
export function projectHealth(
	cards: readonly HealthCard[],
	limit: number | null,
	hours: number,
): ProjectHealth | null {
	// OMP_TRACKER_MAX_TOTAL can hold 0 or no number. With no place the simulation would
	// never end, so only a real limit counts.
	const atOnce =
		limit !== null && Number.isFinite(limit) && limit >= 1 ? limit : null;
	const index = new Map(cards.map((c, i) => [c.id, i]));
	const ids = cards.map((c) => c.id);
	const edges: [card: number, on: number][] = [];
	cards.forEach((c, card) => {
		for (const id of new Set(c.dependsOn)) {
			let on = index.get(id);
			if (on === undefined) {
				on = ids.push(id) - 1;
				index.set(id, on);
			}
			edges.push([card, on]);
		}
	});
	if (edges.length === 0) return null;

	const needs: number[][] = ids.map(() => []);
	const unblocks: number[][] = ids.map(() => []);
	for (const [card, on] of edges) {
		needs[card]!.push(on);
		unblocks[on]!.push(card);
	}
	// Dependencies first. A card on a cycle never enters, so nothing below can loop on it.
	const order: number[] = [];
	const open = needs.map((n) => n.length);
	open.forEach((n, i) => {
		if (n === 0) order.push(i);
	});
	for (const on of order)
		for (const card of unblocks[on]!) if (--open[card]! === 0) order.push(card);
	if (order.length === 0) return null;

	// Every card takes the same time, so the simulation runs in rounds of one card time.
	// `cut` is the edge that the run leaves out; -1 keeps them all.
	const rounds = (cut: number): number => {
		const [cutCard, cutOn] = edges[cut] ?? [-1, -1];
		const rest = new Array<number>(ids.length).fill(1);
		const left = needs.map((n) => n.length);
		if (cutCard >= 0) left[cutCard]!--;
		for (let k = order.length - 1; k >= 0; k--) {
			const on = order[k]!;
			for (const card of unblocks[on]!)
				if (card !== cutCard || on !== cutOn)
					rest[on] = Math.max(rest[on]!, rest[card]! + 1);
		}
		let ready = order.filter((i) => left[i] === 0);
		let n = 0;
		for (; ready.length > 0; n++) {
			ready.sort((a, b) => rest[b]! - rest[a]!);
			const waiting: number[] = [];
			let places = atOnce ?? Number.POSITIVE_INFINITY;
			const ran = ready.filter((i) => {
				if (i >= cards.length || places-- > 0) return true;
				waiting.push(i);
				return false;
			});
			for (const on of ran)
				for (const card of unblocks[on]!)
					if ((card !== cutCard || on !== cutOn) && --left[card]! === 0)
						waiting.push(card);
			ready = waiting;
		}
		return n;
	};

	const length = new Array<number>(ids.length).fill(1);
	const before = new Array<number>(ids.length).fill(-1);
	let end = order[0] ?? -1;
	for (const card of order) {
		for (const on of needs[card]!)
			if (length[on]! + 1 > length[card]!) {
				length[card] = length[on]! + 1;
				before[card] = on;
			}
		if (length[card]! > length[end]!) end = card;
	}
	const chain: string[] = [];
	for (let i = end; i >= 0; i = before[i]!) chain.unshift(ids[i]!);

	const total = rounds(-1);
	let best = -1;
	let saved = 0;
	edges.forEach((_, e) => {
		const less = total - rounds(e);
		if (less > saved) {
			saved = less;
			best = e;
		}
	});
	const costly = edges[best];
	return {
		chain,
		canStart: cards
			.filter((c) => c.queued && c.dependsOn.length === 0)
			.map((c) => c.id),
		atOnce,
		days: (total * hours) / 24,
		costly:
			costly === undefined || saved * hours < MIN_SAVED_HOURS
				? null
				: {
						card: ids[costly[0]]!,
						on: ids[costly[1]]!,
						days: (saved * hours) / 24,
					},
		withoutReason: cards.reduce((sum, c) => sum + c.unexplained, 0),
	};
}

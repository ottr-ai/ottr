import { describe, expect, test } from "bun:test";
import fixture from "./fixtures/tannwald-graph-2027-01-01.json";
import {
	countsForHealth,
	type HealthCard,
	hoursPerCard,
	projectHealth,
} from "./projectHealth.ts";
import fc from "./test/properties.ts";

type Edge = { card: string; on: string };

const card = (id: string, ...dependsOn: string[]): HealthCard => ({
	id,
	queued: true,
	dependsOn,
	unexplained: dependsOn.length,
});

const edgesOf = (cards: readonly HealthCard[]): Edge[] =>
	cards.flatMap((c) =>
		[...new Set(c.dependsOn)].map((on) => ({ card: c.id, on })),
	);

/** The longest path from `id`, by plain recursion. */
function longest(id: string, next: (id: string) => string[]): number {
	return 1 + Math.max(0, ...next(id).map((n) => longest(n, next)));
}

/** All ids: the cards in list order, then the outside cards in the order of their first mention. */
const idsOf = (cards: readonly HealthCard[]): string[] => [
	...new Set([
		...cards.map((c) => c.id),
		...edgesOf(cards).map(({ on }) => on),
	]),
];

/** The number of card times until all cards are done, one step at a time, without the edge `cut`. */
function slowRounds(
	cards: readonly HealthCard[],
	atOnce: number | null,
	cut?: Edge,
): number {
	const ids = idsOf(cards);
	const own = new Set(cards.map((c) => c.id));
	const all = edgesOf(cards);
	const edges = all.filter((e) => e.card !== cut?.card || e.on !== cut.on);
	const isReady = (id: string, done: Set<string>, list: Edge[]) =>
		list.every((e) => e.card !== id || done.has(e.on));
	const remaining = new Map(
		ids.map((id) => [
			id,
			longest(id, (i) => edges.filter((e) => e.on === i).map((e) => e.card)),
		]),
	);
	const done = new Set<string>();
	// The order between equal chains can change the number of steps, so this queue uses the
	// order of projectHealth: cards that waited longer come first. Cards that get ready in the
	// same step follow the order of the cards that freed them, then the list order. At the
	// start, the card that only the cut edge held comes last.
	let queue = ids.filter((id) => isReady(id, done, all));
	queue.push(
		...ids.filter((id) => !queue.includes(id) && isReady(id, done, edges)),
	);
	let steps = 0;
	for (; done.size < ids.length; steps++) {
		queue.sort((a, b) => remaining.get(b)! - remaining.get(a)!);
		const places = queue.filter((id) => own.has(id)).slice(0, atOnce ?? 99);
		const ran = queue.filter((id) => !own.has(id) || places.includes(id));
		queue = queue.filter((id) => !ran.includes(id));
		for (const id of ran) {
			done.add(id);
			for (const e of edges)
				if (e.on === id && isReady(e.card, done, edges)) queue.push(e.card);
		}
	}
	return steps;
}

const graph = fc
	.array(
		fc.record({
			deps: fc.array(fc.nat(99), { maxLength: 3 }),
			queued: fc.boolean(),
			unexplained: fc.nat(3),
			place: fc.nat(),
		}),
		{ minLength: 1, maxLength: 10 },
	)
	.map((rows) =>
		rows
			.map(({ deps, queued, unexplained, place }, i) => ({
				place,
				id: `C${i}`,
				queued,
				unexplained,
				// Card 0 has no earlier card, so it can wait only for outside cards.
				dependsOn: deps.flatMap((d) =>
					d >= 85 ? [`X${d % 3}`] : i > 0 ? [`C${d % i}`] : [],
				),
			}))
			.sort((a, b) => a.place - b.place)
			.map(({ place: _, ...c }): HealthCard => c),
	);

describe("projectHealth", () => {
	test("the Tannwald graph of 2027-01-01 has a chain of 13 and one costly dependency", () => {
		const cards = fixture.cards.map((c) => ({
			id: c.id,
			queued: c.state === "queued",
			dependsOn: c.dependsOn,
			unexplained: c.dependsOn.length,
		}));
		const health = projectHealth(cards, fixture.atOnce, fixture.hoursPerCard)!;
		expect([fixture.atOnce, fixture.hoursPerCard]).toEqual([7, 6.7]);
		expect(health.chain).toHaveLength(13);
		for (const [i, on] of health.chain.slice(0, -1).entries())
			expect(edgesOf(cards)).toContainEqual({ card: health.chain[i + 1]!, on });
		expect(health.canStart).toEqual(["TANN-65"]);
		expect(health.atOnce).toBe(7);
		expect(health.days.toFixed(1)).toBe("3.6");
		expect(health.costly).toMatchObject({ card: "TANN-28", on: "TANN-20" });
		expect(health.costly?.days.toFixed(1)).toBe("1.7");
	});

	test("agrees with a slow reference on random graphs", async () => {
		await fc.assert(
			fc.property(
				graph,
				fc.option(fc.integer({ min: 1, max: 4 })),
				// Half hours from 0.5 to 12: a saving can be below, at or above the 4-hour limit.
				fc.integer({ min: 1, max: 24 }).map((n) => n / 2),
				(cards, atOnce, hours) => {
					const edges = edgesOf(cards);
					const health = projectHealth(cards, atOnce, hours);
					if (edges.length === 0) return expect(health).toBeNull();
					if (health === null) throw new Error("no health despite an edge");

					const needs = (id: string) =>
						edges.filter((e) => e.card === id).map((e) => e.on);
					expect(health.chain).toHaveLength(
						Math.max(...idsOf(cards).map((id) => longest(id, needs))),
					);
					for (const [i, on] of health.chain.slice(0, -1).entries())
						expect(needs(health.chain[i + 1]!)).toContain(on);
					expect(health.canStart).toEqual(
						cards
							.filter((c) => c.queued && needs(c.id).length === 0)
							.map((c) => c.id),
					);
					expect(health.atOnce).toBe(atOnce);
					expect(health.withoutReason).toBe(
						cards.reduce((sum, c) => sum + c.unexplained, 0),
					);

					const total = slowRounds(cards, atOnce);
					const saving = (cut: Edge) => total - slowRounds(cards, atOnce, cut);
					expect(health.days).toBeCloseTo((total * hours) / 24, 9);
					const best = Math.max(...edges.map(saving));
					if (best <= 0 || best * hours < 4)
						return expect(health.costly).toBeNull();
					expect(health.costly?.days).toBeCloseTo((best * hours) / 24, 9);
					const { card, on } = health.costly!;
					expect(edges).toContainEqual({ card, on });
					expect(saving({ card, on })).toBe(best);
				},
			),
		);
	});

	test("60 cards with 100 dependencies take less than 20 ms of processor time", () => {
		const cards = Array.from({ length: 60 }, (_, i) =>
			card(
				`C${i}`,
				...[i - 3, i - 17].filter((on) => on >= 0).map((on) => `C${on}`),
			),
		);
		expect(edgesOf(cards)).toHaveLength(100);
		const start = process.threadCpuUsage();
		const health = projectHealth(cards, 7, 6);
		const { user, system } = process.threadCpuUsage(start);
		expect(health?.chain).toHaveLength(20);
		expect((user + system) / 1000).toBeLessThan(20);
	});

	test("a dependency cycle returns, and the cards outside it still count", () => {
		const cycle = [card("A", "B"), card("B", "A")];
		expect(projectHealth(cycle, 1, 6)).toBeNull();
		expect(
			projectHealth([...cycle, card("C"), card("D", "C")], 1, 6),
		).toMatchObject({ chain: ["C", "D"], canStart: ["C"], days: 0.5 });
	});

	test("names a costly dependency from a saving of exactly 4 hours", () => {
		const cards = [card("A"), card("B", "A")];
		expect(projectHealth(cards, null, 3.9)?.costly).toBeNull();
		expect(projectHealth(cards, null, 4)?.costly).toEqual({
			card: "B",
			on: "A",
			days: 4 / 24,
		});
	});

	test("atOnce null means no limit", () => {
		const cards = [card("A"), card("B"), card("C"), card("D", "A")];
		expect(projectHealth(cards, 1, 24)?.days).toBe(4);
		expect(projectHealth(cards, null, 24)?.days).toBe(2);
	});

	test.each([0, Number.NaN, Number.POSITIVE_INFINITY])(
		"a limit of %p counts as no limit",
		(limit) => {
			const cards = [card("A"), card("B", "A")];
			expect(projectHealth(cards, limit, 24)).toEqual(
				projectHealth(cards, null, 24),
			);
		},
	);

	test("an outside dependency counts in the chain and uses no place", () => {
		// With a place for X, the three cards A, B and X need three steps at one at once.
		const health = projectHealth([card("A", "X"), card("B")], 1, 24);
		expect(health).toMatchObject({ chain: ["X", "A"], canStart: ["B"] });
		expect(health?.days).toBe(2);
	});
});

describe("hoursPerCard", () => {
	const HOUR = 3_600_000;
	const done = (hours: number, doneAt: number) => ({
		firstTurnAt: doneAt - hours * HOUR,
		doneAt,
	});

	test("gives 6 hours below 5 done cards, then the median", () => {
		const cards = [1, 2, 30, 3, 50].map((h, i) => done(h, i * HOUR));
		expect(hoursPerCard([])).toBe(6);
		expect(hoursPerCard(cards.slice(0, 4))).toBe(6);
		expect(hoursPerCard(cards)).toBe(3);
	});

	test("counts only the newest 30 by doneAt", () => {
		// Card i is done at hour i after i hours: the newest 30 of 1..40 are 11..40.
		const cards = Array.from({ length: 40 }, (_, i) =>
			done(i + 1, (i + 1) * HOUR),
		);
		expect(hoursPerCard(cards)).toBe(25.5);
		expect(hoursPerCard(cards.toReversed())).toBe(25.5);
	});
});

test("countsForHealth leaves out review, retro, PR review and release cards", () => {
	expect(countsForHealth({ kind: "work", releaseVersion: null })).toBe(true);
	for (const kind of ["review", "retro", "pr_review"] as const)
		expect(countsForHealth({ kind, releaseVersion: null })).toBe(false);
	expect(countsForHealth({ kind: "work", releaseVersion: "1.2.0" })).toBe(
		false,
	);
});

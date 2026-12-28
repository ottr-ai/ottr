import { expect, test } from "bun:test";
import * as fc from "fast-check";
import type { DoneTopicRow } from "../types.ts";
import {
	CANCELLED_KEY,
	compareDoneRows,
	groupDoneTopics,
	NO_TOPIC_KEY,
} from "./doneTopics.ts";

function row(
	id: string,
	topic: string | null,
	landedAt: number,
	cancelled = false,
): DoneTopicRow {
	return { id, title: id, sessionTitle: "", topic, landedAt, cancelled };
}

const ids = (rows: readonly DoneTopicRow[]): string[] => rows.map((r) => r.id);

test("case and space variants of a topic form one group labelled by the newest row", () => {
	const groups = groupDoneTopics([
		row("X-1", "UI", 1),
		row("X-2", "ui ", 3),
		row("X-3", "Ui", 2),
	]);
	expect(groups).toHaveLength(1);
	expect(groups[0]?.key).toBe("ui");
	expect(groups[0]?.label).toBe("ui");
	expect(ids(groups[0]?.rows ?? [])).toEqual(["X-2", "X-3", "X-1"]);
});

test("with equal landing times the larger id, compared numeric-aware, gives the label", () => {
	const groups = groupDoneTopics([row("X-9", "ui", 5), row("X-10", " UI ", 5)]);
	expect(groups[0]?.label).toBe("UI");
	expect(ids(groups[0]?.rows ?? [])).toEqual(["X-10", "X-9"]);
});

test("null and blank topics land in No topic", () => {
	const groups = groupDoneTopics([row("X-1", null, 1), row("X-2", "   ", 2)]);
	expect(groups).toEqual([
		{
			key: NO_TOPIC_KEY,
			label: "No topic",
			rows: [row("X-2", "   ", 2), row("X-1", null, 1)],
		},
	]);
});

test("a cancelled row lands only in Cancelled and counts in no topic group", () => {
	const groups = groupDoneTopics([
		row("X-1", "ui", 1),
		row("X-2", "ui", 2, true),
	]);
	expect(groups.map((g) => [g.key, ids(g.rows)])).toEqual([
		["ui", ["X-1"]],
		[CANCELLED_KEY, ["X-2"]],
	]);
	expect(groups[1]?.label).toBe("Cancelled");
});

test("topic groups come A to Z case-insensitive, then No topic, then Cancelled", () => {
	const groups = groupDoneTopics([
		row("X-1", "beta", 1),
		row("X-2", "Alpha", 2),
		row("X-3", "gamma", 3),
		row("X-4", null, 4),
		row("X-5", "beta", 5, true),
	]);
	expect(groups.map((g) => g.label)).toEqual([
		"Alpha",
		"beta",
		"gamma",
		"No topic",
		"Cancelled",
	]);
});

test("empty special groups are absent", () => {
	const groups = groupDoneTopics([row("X-1", "beta", 1)]);
	expect(groups.map((g) => g.key)).toEqual(["beta"]);
	expect(groupDoneTopics([])).toEqual([]);
});

test("real topics named Cancelled and No topic stay separate topic groups", () => {
	const groups = groupDoneTopics([
		row("X-1", "Cancelled", 1),
		row("X-2", "No topic", 2),
		row("X-3", null, 3),
		row("X-4", "zeta", 4, true),
	]);
	expect(groups.map((g) => [g.key, g.label])).toEqual([
		["cancelled", "Cancelled"],
		["no topic", "No topic"],
		[NO_TOPIC_KEY, "No topic"],
		[CANCELLED_KEY, "Cancelled"],
	]);
	expect(new Set(groups.map((g) => g.key)).size).toBe(4);
});

test("rows inside a group follow compareDoneRows", () => {
	const rows = [
		row("OTTR-99", "ui", 7),
		row("OTTR-100", "ui", 7),
		row("OTTR-5", "ui", 9),
		row("OTTR-1", "ui", 1),
	];
	const [group] = groupDoneTopics(rows);
	expect(ids(group?.rows ?? [])).toEqual([
		"OTTR-5",
		"OTTR-100",
		"OTTR-99",
		"OTTR-1",
	]);
	expect(ids(group?.rows ?? [])).toEqual(ids([...rows].sort(compareDoneRows)));
});

test("every row lands in exactly one non-empty, sorted group", async () => {
	const topicPool = [
		"UI",
		"ui",
		" Ui ",
		"server",
		"Server",
		"",
		"   ",
		null,
		"Cancelled",
		"No topic",
	];
	const rowArb = fc.record({
		id: fc.nat({ max: 200 }).map((n) => `X-${n}`),
		title: fc.constant("t"),
		sessionTitle: fc.constantFrom("", null, "Shown name"),
		topic: fc.constantFrom(...topicPool),
		landedAt: fc.nat({ max: 5 }),
		cancelled: fc.boolean(),
	});
	const prop = fc.property(fc.array(rowArb, { maxLength: 30 }), (rows) => {
		const groups = groupDoneTopics(rows);
		const seen = new Map<DoneTopicRow, number>();
		for (const g of groups) {
			expect(g.rows.length).toBeGreaterThan(0);
			for (let i = 1; i < g.rows.length; i++) {
				const prev = g.rows[i - 1];
				const cur = g.rows[i];
				if (prev !== undefined && cur !== undefined)
					expect(compareDoneRows(prev, cur)).toBeLessThanOrEqual(0);
			}
			for (const r of g.rows) {
				seen.set(r, (seen.get(r) ?? 0) + 1);
				const topic = r.topic?.trim() ?? "";
				const want = r.cancelled
					? CANCELLED_KEY
					: topic === ""
						? NO_TOPIC_KEY
						: topic.toLowerCase();
				expect(g.key).toBe(want);
			}
		}
		expect(seen.size).toBe(rows.length);
		for (const r of rows) expect(seen.get(r)).toBe(1);
		// The special groups, when present, close the list in this order.
		const keys = groups.map((g) => g.key);
		const tail = keys.filter((k) => k === NO_TOPIC_KEY || k === CANCELLED_KEY);
		expect(keys.slice(keys.length - tail.length)).toEqual(tail);
		expect(new Set(keys).size).toBe(keys.length);
	});
	await fc.assert(prop, { seed: 42, numRuns: 150 });
});

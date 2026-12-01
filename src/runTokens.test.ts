import { describe, expect, test } from "bun:test";
import { RunTokens } from "./runTokens.ts";

describe("gate slot", () => {
	test("bindTurn attaches exactly one turn; a second bind with another turn changes nothing", () => {
		const t = new RunTokens();
		const raw = t.issue({ project: "p1", taskId: "P1-1" });
		// Issued before the turn row existed: the grant binds no turn yet.
		expect(t.check(raw)?.turn).toBeUndefined();
		expect(t.bindTurn(raw, 7)).toBe(true);
		expect(t.check(raw)).toEqual({ project: "p1", taskId: "P1-1", turn: 7 });
		// A different turn refuses and leaves the grant untouched.
		expect(t.bindTurn(raw, 8)).toBe(false);
		expect(t.check(raw)).toEqual({ project: "p1", taskId: "P1-1", turn: 7 });
		// The same turn is a no-op rebind, not a refusal.
		expect(t.bindTurn(raw, 7)).toBe(true);
		expect(t.check(raw)).toEqual({ project: "p1", taskId: "P1-1", turn: 7 });
	});

	test("a grant issued with its turn checks with it; an unknown raw binds nothing", () => {
		const t = new RunTokens();
		const raw = t.issue({ project: "p1", taskId: "P1-2", turn: 3 });
		expect(t.check(raw)).toEqual({ project: "p1", taskId: "P1-2", turn: 3 });
		expect(t.bindTurn(raw, 4)).toBe(false);
		expect(t.bindTurn("f".repeat(64), 1)).toBe(false);
		expect(t.bindTurn("nope", 1)).toBe(false);
	});

	test("two tokens of one card bind their own turns: the predecessor keeps its identity", () => {
		const t = new RunTokens();
		const a = t.issue({ project: "p1", taskId: "P1-3" });
		const b = t.issue({ project: "p1", taskId: "P1-3" });
		expect(t.bindTurn(a, 1)).toBe(true);
		expect(t.bindTurn(b, 2)).toBe(true);
		expect(t.check(a)?.turn).toBe(1);
		expect(t.check(b)?.turn).toBe(2);
		// A cannot adopt b's turn after the fact.
		expect(t.bindTurn(a, 2)).toBe(false);
		expect(t.check(a)?.turn).toBe(1);
	});
});

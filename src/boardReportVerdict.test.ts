import { describe, expect, test } from "bun:test";
import {
	type Card,
	type Facts,
	verdict,
} from "../.agents/skills/check-ottr-board/scripts/board-report.ts";

// OTTR-1252: a lead parked for its review's validation run (waitsValidation)
// reads "waits for validation" in the board report instead of "queued with no
// hold found"; a plain queued card keeps the old verdict. The script is safe to
// import here: its only top-level statement is the import.meta.main guard
// around main(), and report()/resolveMergeHold() run only when called.
const facts: Facts = {
	now: 1_000_000,
	logAgeS: null,
	hold: null,
	leadHold: null,
	mainHold: null,
	depsOpen: [],
	drain: false,
	capFull: false,
	projectCap: null,
	cards: [],
};

function card(extra: Partial<Card>): Card {
	return {
		id: "t1",
		project: "ottr",
		stage: "todo",
		state: "queued",
		...extra,
	};
}

describe("verdict waitsValidation", () => {
	test("a waiting lead reads waits for validation with its review", () => {
		expect(
			verdict(card({ waitsValidation: true, followUpOf: "r1" }), facts),
		).toEqual({
			verdict: "waits",
			note: "waits for validation (review #r1)",
		});
	});

	test("a waiting lead without a review link names it with ?", () => {
		expect(
			verdict(card({ waitsValidation: true, followUpOf: null }), facts),
		).toEqual({
			verdict: "waits",
			note: "waits for validation (review #?)",
		});
	});

	test("a plain queued card still reads queued with no hold found", () => {
		expect(verdict(card({ followUpOf: "r1" }), facts)).toEqual({
			verdict: "check",
			note: "queued with no hold found",
		});
	});

	test("a queued card behind the main hold reads OK with the hold note", () => {
		expect(
			verdict(card({ followUpOf: "r1" }), {
				...facts,
				mainHold: "main hold at abc1234",
			}),
		).toEqual({
			verdict: "OK",
			note: "main hold at abc1234",
		});
	});

	test("the main hold joins the other holds in the note", () => {
		expect(
			verdict(card({ followUpOf: "r1" }), {
				...facts,
				drain: true,
				mainHold: "main hold at abc1234 (card t9 moved it)",
			}),
		).toEqual({
			verdict: "OK",
			note: "drain; main hold at abc1234 (card t9 moved it)",
		});
	});
});

describe("verdict tracked resume waits", () => {
	test("a resumeAfter park reads its resume time, over a legacy resume reason", () => {
		expect(
			verdict(
				card({
					state: "needs_you",
					needsReason: "Please resume this card after 2026-12-24T00:00:00Z.",
					resumeAfter: 86_400_000,
				}),
				facts,
			),
		).toEqual({
			verdict: "waits",
			note: "resumes after 1970-01-02T00:00:00.000Z",
		});
	});

	test("a resumeWhenDone park reads the awaited card id", () => {
		expect(
			verdict(
				card({
					state: "needs_you",
					needsReason: "Please resume this card when OTTR-1401 is done.",
					resumeWhenDone: "X-1",
				}),
				facts,
			),
		).toEqual({
			verdict: "waits",
			note: "resumes when #X-1 is done",
		});
	});
});

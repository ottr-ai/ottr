import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROPOSED_REASON_PREFIX } from "./prompts.ts";
import {
	isoWeek,
	isRulesFile,
	lineCount,
	openBatch,
	oversizedRulesFiles,
} from "./retroBatch.ts";
import fc from "./test/properties.ts";
import type { RetroBatch } from "./types.ts";

const DAY_MS = 86_400_000;
const dirs: string[] = [];

afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("isoWeek", () => {
	test("uses the ISO week-year at year ends", () => {
		expect(isoWeek(Date.parse("2026-11-30T00:00:00Z"))).toBe("2026-W49");
		expect(isoWeek(Date.parse("2026-12-31T12:00:00Z"))).toBe("2026-W53");
		expect(isoWeek(Date.parse("2027-01-01T00:00:00Z"))).toBe("2026-W53");
		expect(isoWeek(Date.parse("2027-01-04T00:00:00Z"))).toBe("2027-W01");
		expect(isoWeek(Date.parse("2024-12-30T00:00:00Z"))).toBe("2025-W01");
		expect(isoWeek(Date.parse("2021-01-03T23:59:59Z"))).toBe("2020-W53");
		expect(isoWeek(Date.parse("2026-01-05T00:00:00Z"))).toBe("2026-W02");
	});

	test("counts in UTC: Sunday 23:59 and Monday 00:00 are different weeks", () => {
		expect(isoWeek(Date.parse("2026-12-06T23:59:59.999Z"))).toBe("2026-W49");
		expect(isoWeek(Date.parse("2026-12-07T00:00:00Z"))).toBe("2026-W50");
	});

	test("property: the format holds and one Monday-start UTC week has one key", async () => {
		// 1970-01-05 is a Monday; the range stays inside four-digit years.
		const monday0 = Date.parse("1970-01-05T00:00:00Z");
		const maxWeeks = Math.floor(
			(Date.parse("9999-12-20T00:00:00Z") - monday0) / (7 * DAY_MS),
		);
		await fc.assert(
			fc.property(
				fc.integer({ min: 0, max: maxWeeks }),
				fc.integer({ min: 0, max: 7 * DAY_MS - 1 }),
				fc.integer({ min: 0, max: 7 * DAY_MS - 1 }),
				(week, a, b) => {
					const start = monday0 + week * 7 * DAY_MS;
					const key = isoWeek(start + a);
					expect(key).toMatch(/^\d{4}-W(0[1-9]|[1-4]\d|5[0-3])$/);
					expect(isoWeek(start + b)).toBe(key);
					expect(isoWeek(start + 7 * DAY_MS)).not.toBe(key);
				},
			),
		);
	});
});

describe("isRulesFile", () => {
	test("matches projects/<name>/AGENTS.md only", () => {
		expect(isRulesFile("projects/x/AGENTS.md")).toBe(true);
		expect(isRulesFile("projects/ottr/AGENTS.md")).toBe(true);
		expect(isRulesFile("projects/a/b/AGENTS.md")).toBe(false);
		expect(isRulesFile("x/AGENTS.md")).toBe(false);
		expect(isRulesFile("AGENTS.md")).toBe(false);
		expect(isRulesFile("projects/AGENTS.md")).toBe(false);
		expect(isRulesFile("projects//AGENTS.md")).toBe(false);
		expect(isRulesFile("projects/../AGENTS.md")).toBe(false);
		expect(isRulesFile("projects/x/AGENTS.md.bak")).toBe(false);
		expect(isRulesFile("projects/x/agents.md")).toBe(false);
		expect(isRulesFile("a/projects/x/AGENTS.md")).toBe(false);
	});
});

describe("lineCount", () => {
	test("a final newline adds no line", () => {
		expect(lineCount("")).toBe(0);
		expect(lineCount("a")).toBe(1);
		expect(lineCount("a\n")).toBe(1);
		expect(lineCount("a\nb")).toBe(2);
		expect(lineCount("a\nb\n")).toBe(2);
		expect(lineCount("\n")).toBe(1);
		expect(lineCount("a\n\n")).toBe(2);
	});
});

describe("oversizedRulesFiles", () => {
	function worktree(files: Record<string, string>): string {
		const wt = mkdtempSync(join(tmpdir(), "retro-batch-"));
		dirs.push(wt);
		for (const [path, text] of Object.entries(files)) {
			const full = join(wt, path);
			mkdirSync(join(full, ".."), { recursive: true });
			writeFileSync(full, text);
		}
		return wt;
	}
	const lines = (n: number, end = "\n") =>
		`${Array.from({ length: n }, (_, i) => `line ${i}`).join("\n")}${end}`;

	test("lists only changed rules files above 200 lines", () => {
		const wt = worktree({
			"projects/a/AGENTS.md": lines(201),
			"projects/b/AGENTS.md": lines(200),
			"projects/c/AGENTS.md": lines(201, ""),
			"projects/d/AGENTS.md": lines(200, ""),
			"README.md": lines(500),
			"projects/e/AGENTS.md": lines(300),
		});
		expect(
			oversizedRulesFiles(wt, [
				"projects/a/AGENTS.md",
				"projects/b/AGENTS.md",
				"projects/c/AGENTS.md",
				"projects/d/AGENTS.md",
				"README.md",
			]),
		).toEqual([
			{ path: "projects/a/AGENTS.md", lines: 201 },
			{ path: "projects/c/AGENTS.md", lines: 201 },
		]);
	});

	test("a deleted rules file passes", () => {
		const wt = worktree({});
		expect(oversizedRulesFiles(wt, ["projects/gone/AGENTS.md"])).toEqual([]);
	});

	test("reads each rules file through the injected reader, relative to the worktree", () => {
		const reads: [string, string][] = [];
		const over = oversizedRulesFiles(
			"/wt",
			["projects/x/AGENTS.md", "src/a.ts"],
			(wt, path) => {
				reads.push([wt, path]);
				return lines(250);
			},
		);
		expect(reads).toEqual([["/wt", "projects/x/AGENTS.md"]]);
		expect(over).toEqual([{ path: "projects/x/AGENTS.md", lines: 250 }]);
	});
});

describe("openBatch", () => {
	const batch: RetroBatch = {
		project: "p",
		week: "2026-W49",
		entries: [{ source: "P-1", sourceProject: "p" }],
	};
	const card = (id: string, over: object = {}) => ({
		id,
		retroBatch: batch,
		cancelledAt: null as number | null,
		state: "needs_you" as const,
		needsReason: `${PROPOSED_REASON_PREFIX}P-1. Accept starts it.`,
		...over,
	});
	const noTurns = async () => 0;

	test("finds the held, untouched batch card of the key", async () => {
		const open = card("A-3");
		expect(
			await openBatch(
				[card("A-1", { retroBatch: null }), open],
				"p",
				"2026-W49",
				noTurns,
			),
		).toBe(open);
	});

	test("skips a card of another key, a cancelled, started, accepted or turned card", async () => {
		const closed = [
			card("A-1", { retroBatch: { ...batch, week: "2026-W50" } }),
			card("A-2", { retroBatch: { ...batch, project: "q" } }),
			card("A-3", { cancelledAt: 1 }),
			card("A-4", { state: "queued" }),
			card("A-5", { needsReason: "Why: something else" }),
			card("A-6", { needsReason: null }),
		];
		expect(await openBatch(closed, "p", "2026-W49", noTurns)).toBeNull();
		expect(
			await openBatch([card("A-7")], "p", "2026-W49", async () => 1),
		).toBeNull();
	});
});

import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	assessPlantGreenRun,
	baselineIsComparable,
	normalizeTestName,
	summarizeRunOutput,
} from "./root-gate-acceptance.ts";

describe("summarizeRunOutput", () => {
	test("extracts bun's summary counts and every failed test name", () => {
		const output = [
			"src/canaryTurn.test.ts:",
			"(fail) a canary turn under a real second uid passes and names the historic faults [requires uid 0] [780.09ms]",
			"src/turnUid.test.ts:",
			"(fail) main checkout guard layout (OTTR-1365) > the turn uid commits on its card branch but cannot move main [74.32ms]",
			"",
			" 9881 pass",
			" 26 skip",
			" 15 fail",
			" 178488 expect() calls",
			"Ran 9922 tests across 235 files. [1113.33s]",
		].join("\n");
		const s = summarizeRunOutput(output);
		expect(s.passed).toBe(9881);
		expect(s.failed).toBe(15);
		// The names are bun's verbatim `(fail)` lines, timing suffix included.
		expect(s.failedTests[0]).toContain(
			"a canary turn under a real second uid passes and names the historic faults",
		);
		expect(s.failedTests[1]).toContain(
			"the turn uid commits on its card branch but cannot move main",
		);
	});

	test("a run with no summary line and no failures reads as nulls with no names", () => {
		const s = summarizeRunOutput("# the clone worked\n");
		expect(s.passed).toBeNull();
		expect(s.failed).toBeNull();
		expect(s.failedTests).toEqual([]);
	});

	test("the first summary line wins (the plant-green run appended later is a separate record)", () => {
		const s = summarizeRunOutput(" 12 pass\n 1 fail\n");
		expect(s.passed).toBe(12);
		expect(s.failed).toBe(1);
		expect(s.failedTests).toEqual([]);
	});
});

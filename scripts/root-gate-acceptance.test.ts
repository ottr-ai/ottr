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
	type GateRunRecord,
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

	test("the last summary block wins when the output carries two", () => {
		const s = summarizeRunOutput(
			[
				" 12 pass",
				" 0 skip",
				" 1 fail",
				"Ran 13 tests across 2 files. [1.00s]",
				" 20 pass",
				" 1 skip",
				" 2 fail",
				"Ran 23 tests across 3 files. [2.00s]",
			].join("\n"),
		);
		expect(s.passed).toBe(20);
		expect(s.failed).toBe(2);
		expect(s.failedTests).toEqual([]);
	});

	test("the summary block wins over an earlier stray count line", () => {
		// The first host run read "409 pass" from a stray count line earlier in
		// the streamed output while the real block said 9998: the counts must
		// come from bun's summary block, parsed as one unit.
		const output = [
			"some earlier line 409 pass",
			"(fail) a real failure [1.00ms]",
			"",
			" 9998 pass",
			" 26 skip",
			" 10 fail",
			" 182294 expect() calls",
			"Ran 10034 tests across 238 files. [780.95s]",
		].join("\n");
		const s = summarizeRunOutput(output);
		expect(s.passed).toBe(9998);
		expect(s.failed).toBe(10);
		expect(s.failedTests).toEqual(["a real failure [1.00ms]"]);
	});

	test("a failure line echoed twice (streamed and recap) reads once", () => {
		const line =
			"(fail) prepareMergeHome configuration copy > rejects a directory link cycle [5.01ms]";
		const s = summarizeRunOutput(
			[
				line,
				line,
				"",
				" 100 pass",
				" 1 fail",
				"Ran 101 tests across 2 files. [5.00s]",
			].join("\n"),
		);
		expect(s.failedTests).toEqual([
			"prepareMergeHome configuration copy > rejects a directory link cycle [5.01ms]",
		]);
	});
});

describe("normalizeTestName", () => {
	test("strips bun's trailing timing suffix, marker suffixes aside", () => {
		expect(
			normalizeTestName(
				"a canary turn under a real second uid passes and names the historic faults [requires uid 0] [780.09ms]",
			),
		).toBe(
			"a canary turn under a real second uid passes and names the historic faults [requires uid 0]",
		);
		expect(normalizeTestName("the gate parks the card [1.00s]")).toBe(
			"the gate parks the card",
		);
		expect(normalizeTestName("no timing suffix")).toBe("no timing suffix");
	});
});

describe("baselineIsComparable", () => {
	test("a red baseline with the full name set is comparable", () => {
		expect(
			baselineIsComparable({
				command: "c",
				exitCode: 1,
				passed: 100,
				failed: 2,
				failedTests: ["a [1.00ms]", "b [2.00ms]"],
			}),
		).toBe(true);
	});

	test("a green baseline is comparable", () => {
		expect(
			baselineIsComparable({
				command: "c",
				exitCode: 0,
				passed: 100,
				failed: 0,
				failedTests: [],
			}),
		).toBe(true);
	});

	test("a red baseline without a parsable summary is not comparable", () => {
		expect(
			baselineIsComparable({
				command: "c",
				exitCode: 1,
				passed: null,
				failed: null,
				failedTests: [],
			}),
		).toBe(false);
	});

	test("a red baseline whose extracted names trail its count is not comparable", () => {
		expect(
			baselineIsComparable({
				command: "c",
				exitCode: 1,
				passed: 100,
				failed: 3,
				failedTests: ["a [1.00ms]"],
			}),
		).toBe(false);
	});
});

describe("assessPlantGreenRun", () => {
	const baseline: GateRunRecord = {
		command: "c",
		exitCode: 1,
		passed: 100,
		failed: 2,
		failedTests: ["real failure one [1.00ms]", "real failure two [2.00ms]"],
	};

	test("the baseline's own failures, plant absent: the cycle holds despite the red baseline", () => {
		const green: GateRunRecord = {
			command: "c",
			exitCode: 1,
			passed: 100,
			failed: 2,
			failedTests: ["real failure one [9.00ms]", "real failure two [9.00ms]"],
		};
		expect(
			assessPlantGreenRun(baseline, green, "planted root-only failure"),
		).toBeNull();
	});

	test("a fully green run over a red baseline holds (the baseline's failures were fixed between runs)", () => {
		const green: GateRunRecord = {
			command: "c",
			exitCode: 0,
			passed: 102,
			failed: 0,
			failedTests: [],
		};
		expect(
			assessPlantGreenRun(baseline, green, "planted root-only failure"),
		).toBeNull();
	});

	test("the plant still failing after removal fails the cycle", () => {
		const green: GateRunRecord = {
			command: "c",
			exitCode: 1,
			passed: 100,
			failed: 3,
			failedTests: [
				"real failure one [1.00ms]",
				"real failure two [2.00ms]",
				"planted root-only failure [0.01ms]",
			],
		};
		const problem = assessPlantGreenRun(
			baseline,
			green,
			"planted root-only failure",
		);
		expect(problem).toContain("planted failure still appears");
		expect(problem).toContain("planted root-only failure");
	});

	test("a failure the baseline did not have fails the cycle", () => {
		const green: GateRunRecord = {
			command: "c",
			exitCode: 1,
			passed: 100,
			failed: 3,
			failedTests: [
				"real failure one [1.00ms]",
				"real failure two [2.00ms]",
				"a fresh failure [3.00ms]",
			],
		};
		const problem = assessPlantGreenRun(
			baseline,
			green,
			"planted root-only failure",
		);
		expect(problem).toContain("failures neither adjacent run had");
		expect(problem).toContain("a fresh failure");
	});

	test("a known failure the baseline sample missed but the planted run carried reads as known", () => {
		// The known root-only group varies run to run on the host (the
		// prepareMergeHome link group and the guard-layout group swap), so the
		// allowance is the union of the two adjacent samples: the baseline run
		// and the planted run without the plant itself.
		const red: GateRunRecord = {
			command: "c",
			exitCode: 1,
			passed: 100,
			failed: 3,
			failedTests: [
				"real failure one [1.00ms]",
				"guard layout group member [2.00ms]",
				"planted root-only failure [0.01ms]",
			],
		};
		const green: GateRunRecord = {
			command: "c",
			exitCode: 1,
			passed: 100,
			failed: 2,
			failedTests: [
				"real failure one [9.00ms]",
				"guard layout group member [3.00ms]",
			],
		};
		expect(
			assessPlantGreenRun(baseline, green, "planted root-only failure", red),
		).toBeNull();
	});

	test("a run without a parsable summary fails closed", () => {
		const green: GateRunRecord = {
			command: "c",
			exitCode: 0,
			passed: null,
			failed: null,
			failedTests: [],
		};
		expect(
			assessPlantGreenRun(baseline, green, "planted root-only failure"),
		).toContain("no parsable bun summary");
	});

	test("a run whose extracted names trail its count fails closed", () => {
		const green: GateRunRecord = {
			command: "c",
			exitCode: 1,
			passed: 100,
			failed: 3,
			failedTests: ["real failure one [1.00ms]"],
		};
		expect(
			assessPlantGreenRun(baseline, green, "planted root-only failure"),
		).toContain("would be blind to a new failure");
	});
});

/** The docker shim stands in for the real ottr-worker:local run: it reads the
 *  mounted clone the way the script's docker invocation mounts it and emits a
 *  canned bun output — the suite's two known root-only failures, plus the
 *  planted failure only while the plant file exists. Every run exits 1: the
 *  baseline is red, the planted run is red, and the run after removal is red
 *  again on the same two known failures. The cycle must hold as a delta
 *  against the recorded baseline, not against a green suite. */
const DOCKER_SHIM = `#!/usr/bin/env bun
import { existsSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
let clone = "";
for (let i = 0; i < args.length; i++) {
	if (args[i] === "-v" && i + 1 < args.length) {
		clone = (args[i + 1] ?? "").split(":")[0] ?? "";
	}
}
const known = [
	"src/real.test.ts:",
	"(fail) real root-only failure one [1.00ms]",
	"(fail) real root-only failure two [2.00ms]",
];
	if (clone !== "" && existsSync(join(clone, "planted-root-only.test.ts"))) {
	console.log(
		[
			"src/planted-root-only.test.ts:",
			"(fail) planted root-only failure [0.01ms]",
			...known,
			"",
			" 100 pass",
			" 0 skip",
			" 3 fail",
			"Ran 103 tests across 2 files. [10.00ms]",
		].join("\\n"),
	);
	process.exit(1);
}
console.log(
	[
		...known,
		"",
		" 100 pass",
		" 0 skip",
		" 2 fail",
		"Ran 102 tests across 1 file. [10.00ms]",
	].join("\\n"),
);
process.exit(1);
`;

describe("the planted cycle end to end (docker shim)", () => {
	test(
		"a red baseline is recorded, the planted failure names itself in the red run, " +
			"and removal adds no failure the baseline did not have",
		() => {
			const fixture = mkdtempSync(join(tmpdir(), "ottr-root-gate-fixture-"));
			const shimDir = mkdtempSync(join(tmpdir(), "ottr-root-gate-shim-"));
			try {
				writeFileSync(
					join(fixture, "package.json"),
					'{\n\t"name": "fixture",\n\t"private": true\n}\n',
				);
				writeFileSync(join(fixture, "bun.lock"), "");
				for (const args of [
					["init", "-q"],
					["add", "-A"],
					[
						"-c",
						"user.name=fixture",
						"-c",
						"user.email=fixture@example.invalid",
						"commit",
						"-q",
						"-m",
						"fixture",
					],
				]) {
					const step = spawnSync("git", args, { cwd: fixture });
					expect(step.status).toBe(0);
				}
				writeFileSync(join(shimDir, "docker"), DOCKER_SHIM);
				chmodSync(join(shimDir, "docker"), 0o755);
				const run = spawnSync(
					process.execPath,
					[
						join(import.meta.dir, "root-gate-acceptance.ts"),
						"--plant",
						"--repo",
						fixture,
					],
					{
						cwd: import.meta.dir,
						env: {
							...process.env,
							PATH: `${shimDir}:${process.env.PATH ?? ""}`,
						},
						encoding: "utf8",
						timeout: 120_000,
					},
				);
				// Before the delta plant cycle this failed at the baseline stage:
				// the script exited 1 with "the uid-0 suite run exited 1" and
				// never planted.
				expect(run.status).toBe(0);
				const summary = JSON.parse(
					readFileSync("/tmp/ottr-root-gate-last-run-summary.json", "utf8"),
				) as { runs: GateRunRecord[] };
				expect(summary.runs.length).toBe(3);
				const [baseline, red, green] = summary.runs;
				expect(baseline?.exitCode).toBe(1);
				expect(baseline?.failed).toBe(2);
				expect(red?.failed).toBe(3);
				expect(red?.failedTests.join("\n")).toContain(
					"planted root-only failure",
				);
				expect(green?.failed).toBe(2);
				expect(green?.failedTests.join("\n")).not.toContain(
					"planted root-only failure",
				);
				// The green run's failures are the baseline's own, timings aside:
				// the no-new-failures delta, normalized through bun's timing suffix.
				expect(green?.failedTests.map(normalizeTestName)).toEqual(
					baseline?.failedTests.map(normalizeTestName),
				);
			} finally {
				rmSync(fixture, { recursive: true, force: true });
				rmSync(shimDir, { recursive: true, force: true });
				rmSync("/tmp/ottr-root-gate-last-run-summary.json", { force: true });
				rmSync("/tmp/ottr-root-gate-last-run.log", { force: true });
			}
		},
	);
});

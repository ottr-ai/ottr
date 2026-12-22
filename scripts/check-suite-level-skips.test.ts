import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { suiteLevelSkipProblems } from "./check-suite-level-skips.ts";

// The fixture strings assemble the selector from parts so this test file does
// not carry the literal the guard scans for.
const SUITE_SKIP_IF = ["describe", ".skipIf("].join("");
const SUITE_SKIP = ["describe", ".skip("].join("");

function fixtureDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "ottr-suite-skip-guard-"));
	mkdirSync(join(dir, "src", "nested"), { recursive: true });
	return dir;
}

describe("suite-level skip guard", () => {
	test("a suite gated with skipIf or skip fails the check, nested included", () => {
		const dir = fixtureDir();
		try {
			writeFileSync(
				join(dir, "src", "gated.test.ts"),
				[
					`${SUITE_SKIP_IF}(condition)("a suite", () => {`,
					'\ttest("inside", () => {});',
					"});",
					"",
					`${SUITE_SKIP}("another suite", () => {});`,
					"",
				].join("\n"),
			);
			writeFileSync(
				join(dir, "src", "nested", "deep.test.ts"),
				`${SUITE_SKIP_IF}(other)("deep suite", () => {});\n`,
			);
			const problems = suiteLevelSkipProblems([join(dir, "src")], [], dir);
			expect(problems).toHaveLength(3);
			expect(problems[0]).toContain("src/gated.test.ts:1");
			expect(problems[0]).toContain("describeWhen");
			expect(problems[1]).toContain("src/gated.test.ts:5");
			expect(problems[2]).toContain("src/nested/deep.test.ts");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("describeWhen registrations, test-level skips, and non-test files pass", () => {
		const dir = fixtureDir();
		try {
			writeFileSync(
				join(dir, "src", "gated.test.ts"),
				[
					'import { describeWhen } from "./test/describeWhen.ts";',
					'describeWhen(condition)("a suite", () => {',
					'\ttest.skipIf(process.platform === "win32")("inner", () => {});',
					"});",
					"",
				].join("\n"),
			);
			writeFileSync(
				join(dir, "src", "helper.ts"),
				`export const bad = ${SUITE_SKIP_IF}(x)("y", () => {});\n`,
			);
			expect(suiteLevelSkipProblems([join(dir, "src")], [], dir)).toEqual([]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a flat root file outside the scanned dirs is checked too", () => {
		const dir = fixtureDir();
		try {
			const file = join(dir, "rootLevel.test.ts");
			writeFileSync(
				file,
				`${SUITE_SKIP_IF}(condition)("a suite", () => {});\n`,
			);
			const problems = suiteLevelSkipProblems([], [file], dir);
			expect(problems).toHaveLength(1);
			expect(problems[0]).toContain("rootLevel.test.ts:1");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

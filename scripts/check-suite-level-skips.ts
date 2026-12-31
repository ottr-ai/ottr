// The suite-level skip guard (OTTR-1511): bun counts a skipped suite
// (describe.skipIf / describe.skip) as one skipped test in its printed summary
// and junit output, but the inspector's TestReporter stream never reports a
// suite-level skip. Stryker's dry-run data-completeness check compares the two
// counts, so a suite-level skip whose condition is true fails every dry run of
// every full-suite config with "bun's summary counts N skipped test(s), but
// the Bun inspector reported N-1". Test files therefore gate suite
// registration with describeWhen (src/test/describeWhen.ts) instead of the
// skipIf/skip suite selectors, and this check fails `bun run check` while any
// test file still carries the selector, so the pattern cannot come back
// silently. Test-level skips (test.skipIf, test.skip) are fine: the inspector
// reports each of them.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const REPO_ROOT = join(import.meta.dir, "..");
const SUITE_SKIP_PATTERN = /\bdescribe\.(?:skipIf|skip)\s*\(/;

/** The drift rule, exported for the script's unit test: every .test.ts file
 *  under the given dirs (recursively) or beside them at the given repo root
 *  that gates a suite with describe.skipIf/describe.skip is a problem. Paths
 *  are keyed relative to repoRoot, so the unit test can point the rule at a
 *  fixture tree. */
export function suiteLevelSkipProblems(
	testDirs: string[],
	rootFiles: string[],
	repoRoot: string,
): string[] {
	const files: string[] = [];
	for (const dir of testDirs) files.push(...walkTestFiles(dir));
	for (const file of rootFiles) {
		if (file.endsWith(".test.ts")) files.push(file);
	}
	const problems: string[] = [];
	for (const file of files) {
		const rel = toRepoRel(file, repoRoot);
		if (rel === null) continue;
		const lines = readFileSync(file, "utf8").split("\n");
		for (const [index, line] of lines.entries()) {
			// Comment lines may name the selectors in prose; only code gates a suite.
			const trimmed = line.trim();
			if (
				trimmed.startsWith("//") ||
				trimmed.startsWith("/*") ||
				trimmed.startsWith("*")
			)
				continue;
			if (SUITE_SKIP_PATTERN.test(line)) {
				problems.push(
					`${rel}:${index + 1} gates a suite with describe.skipIf/describe.skip: bun counts the skipped suite in its summary but the inspector never reports it, so the Stryker dry-run completeness check fails whenever the condition is true; gate the registration with describeWhen (src/test/describeWhen.ts) instead`,
				);
			}
		}
	}
	return problems;
}

function walkTestFiles(dir: string): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) out.push(...walkTestFiles(full));
		else if (entry.name.endsWith(".test.ts")) out.push(full);
	}
	// Each file system lists a directory in its own order.
	return out.sort();
}

/** Paths relative to the given repo root match the problem keys; anything
 *  else (a caller scanning a foreign dir) is skipped rather than mis-keyed. */
function toRepoRel(file: string, repoRoot: string): string | null {
	const marker = `${repoRoot}/`;
	if (!file.startsWith(marker)) return null;
	return file.slice(marker.length);
}

const problems = suiteLevelSkipProblems(
	[join(REPO_ROOT, "src"), join(REPO_ROOT, "scripts")],
	[REPO_ROOT],
	REPO_ROOT,
);
if (problems.length > 0) {
	console.error(problems.map((p) => `- ${p}`).join("\n"));
	process.exit(1);
}
console.log(
	"suite-level-skips: ok (no test file gates a suite with describe.skipIf/skip)",
);

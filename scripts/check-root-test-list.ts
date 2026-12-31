// The root test gate's drift check (docs/specs/root-only-test-gate.md): every
// test file that carries a root-gated test must be covered by the gate — in
// its full-file lists, its name-filtered jobs — or excluded with a reason. A
// new `[requires uid 0]` test file that is neither fails `bun run check`
// instead of rotting outside the gate. The walk is recursive over src/ and
// scripts/ and flat over the repository root, so a root-only test in a nested
// directory or outside src/ cannot hide from it.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
	ROOT_GATE_EXCLUDED,
	ROOT_GATE_FILES,
	ROOT_GATE_FILTERED,
	ROOT_GATE_HEAVY_FILES,
} from "../src/rootTestGate.ts";

const REPO_ROOT = join(import.meta.dir, "..");
// Gate-shaped markers only: an explicit `[requires uid 0]` test name, the
// house isRoot/isRootLinux variables, uid-ternary test selectors
// (`uid === 0 ? test : test.skip`, the identityTest shape), and bun's
// skipIf gated on the process uid. A bare `process.getuid()` assertion in a
// test that runs under every uid is not a gate and must not flag the file;
// platform and tool-availability skips are not uid gates either.
const MARKERS = [
	"[requires uid 0]",
	"isRoot",
	"uid === 0 ? test",
	"uid === 0 ||",
	"skipIf(process.getuid",
	"skipIf(!isRoot",
] as const;

/** The drift rule, exported for the script's unit test: every .test.ts file
 *  under the given dirs (recursively) or beside them at the given repo root
 *  that carries a root-gated test must be in the gate's file lists, its
 *  filtered jobs, or its exclusions with a real reason. Paths are keyed
 *  relative to repoRoot, so the unit test can point the rule at a fixture
 *  tree. */
export function rootGateListProblems(
	testDirs: string[],
	rootFiles: string[],
	repoRoot: string,
): string[] {
	const gated: string[] = [];
	for (const dir of testDirs) {
		gated.push(...walkTestFiles(dir));
	}
	for (const file of rootFiles) {
		if (file.endsWith(".test.ts")) gated.push(file);
	}
	const covered = new Set<string>([
		...ROOT_GATE_FILES,
		...ROOT_GATE_HEAVY_FILES,
		...ROOT_GATE_FILTERED.map((j) => j.file),
	]);
	const problems: string[] = [];
	for (const file of gated) {
		const rel = toRepoRel(file, repoRoot);
		if (rel === null) continue;
		if (covered.has(rel)) continue;
		const reason = ROOT_GATE_EXCLUDED[rel];
		if (reason === undefined) {
			problems.push(
				`${rel} carries a root-gated test but is neither in the root gate's file lists, its filtered jobs, nor excluded with a reason (src/rootTestGate.ts ROOT_GATE_FILES / ROOT_GATE_FILTERED / ROOT_GATE_EXCLUDED)`,
			);
		} else if (reason.trim().length < 10) {
			problems.push(`${rel} is excluded without a real reason`);
		}
	}
	return problems;
}

function walkTestFiles(dir: string): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) out.push(...walkTestFiles(full));
		else if (entry.name.endsWith(".test.ts"))
			if (MARKERS.some((m) => readFileSync(full, "utf8").includes(m)))
				out.push(full);
	}
	// Each file system lists a directory in its own order.
	return out.sort();
}

/** Paths relative to the given repo root match the gate's list keys; anything
 *  else (a caller scanning a foreign dir) is skipped rather than mis-keyed. */
function toRepoRel(file: string, repoRoot: string): string | null {
	const marker = `${repoRoot}/`;
	if (!file.startsWith(marker)) return null;
	return file.slice(marker.length);
}

const problems = rootGateListProblems(
	[join(REPO_ROOT, "src"), join(REPO_ROOT, "scripts")],
	[REPO_ROOT],
	REPO_ROOT,
);
if (problems.length > 0) {
	console.error(problems.map((p) => `- ${p}`).join("\n"));
	process.exit(1);
}
console.log(
	`root-test-list: ok (${ROOT_GATE_FILES.length + ROOT_GATE_HEAVY_FILES.length} gated files, ${ROOT_GATE_FILTERED.length} filtered jobs, ${Object.keys(ROOT_GATE_EXCLUDED).length} excluded with reasons)`,
);

// The root test gate's drift check (docs/specs/root-only-test-gate.md): every
// test file that carries a root-gated test must be in the gate's file list or
// in its excluded map with a reason. A new `[requires uid 0]` test file that
// is neither fails `bun run check` instead of rotting outside the gate.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
	ROOT_GATE_EXCLUDED,
	ROOT_GATE_FILES,
	ROOT_GATE_HEAVY_FILES,
} from "../src/rootTestGate.ts";

const SRC = join(import.meta.dir, "..", "src");
const MARKERS = ["[requires uid 0]", "isRoot", "getuid"] as const;

/** The drift rule, exported for the script's unit test: every test file under
 *  srcDir that carries a root-gated test must be in the gate's file list or in
 *  its excluded map with a real reason. */
export function rootGateListProblems(srcDir: string): string[] {
	const gated: string[] = [];
	for (const name of readdirSync(srcDir)) {
		if (!name.endsWith(".test.ts")) continue;
		const text = readFileSync(join(srcDir, name), "utf8");
		if (MARKERS.some((m) => text.includes(m))) gated.push(`src/${name}`);
	}
	const listed = new Set<string>([
		...ROOT_GATE_FILES,
		...ROOT_GATE_HEAVY_FILES,
	]);
	const problems: string[] = [];
	for (const file of gated) {
		if (listed.has(file)) continue;
		const reason = ROOT_GATE_EXCLUDED[file];
		if (reason === undefined) {
			problems.push(
				`${file} carries a root-gated test but is neither in the root gate's file list nor excluded with a reason (src/rootTestGate.ts ROOT_GATE_FILES / ROOT_GATE_EXCLUDED)`,
			);
		} else if (reason.trim().length < 10) {
			problems.push(`${file} is excluded without a real reason`);
		}
	}
	return problems;
}

const problems = rootGateListProblems(SRC);
if (problems.length > 0) {
	console.error(problems.map((p) => `- ${p}`).join("\n"));
	process.exit(1);
}
console.log(
	`root-test-list: ok (${ROOT_GATE_FILES.length + ROOT_GATE_HEAVY_FILES.length} gated files, ${Object.keys(ROOT_GATE_EXCLUDED).length} excluded with reasons)`,
);

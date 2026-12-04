import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	ROOT_GATE_EXCLUDED,
	ROOT_GATE_FILES,
	ROOT_GATE_FILTERED,
	ROOT_GATE_HEAVY_FILES,
} from "../src/rootTestGate.ts";
import { rootGateListProblems } from "./check-root-test-list.ts";

/** A fixture tree shaped like the repo: src/ with a nested dir, so the
 *  relative keys match the gate's lists. */
function fixtureDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "ottr-rootgate-list-"));
	mkdirSync(join(dir, "src", "nested"), { recursive: true });
	return dir;
}

describe("root test list drift check", () => {
	test("a root-gated file outside the coverage fails the check, nested included", () => {
		const dir = fixtureDir();
		try {
			writeFileSync(
				join(dir, "src", "newRootThing.test.ts"),
				'test.skipIf(process.getuid?.() !== 0)("new root fixture", () => {});\n',
			);
			writeFileSync(
				join(dir, "src", "nested", "deepRootThing.test.ts"),
				"const isRoot = process.getuid?.() === 0;\n",
			);
			const problems = rootGateListProblems([join(dir, "src")], [], dir);
			expect(problems).toHaveLength(2);
			expect(problems[0]).toContain("src/newRootThing.test.ts");
			expect(problems[1]).toContain("src/nested/deepRootThing.test.ts");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a file the gate lists, filters, or excludes with a reason passes", () => {
		const dir = fixtureDir();
		try {
			writeFileSync(
				join(dir, "src", "turnUid.test.ts"),
				"const isRoot = process.getuid?.() === 0;\n",
			);
			writeFileSync(
				join(dir, "src", "turn.test.ts"),
				'rootTest("under a root runner", () => {});\n',
			);
			const excluded = Object.keys(ROOT_GATE_EXCLUDED)[0] ?? "";
			if (excluded === "") throw new Error("the exclusions map is empty");
			writeFileSync(join(dir, excluded), "const isRoot = 0;\n");
			expect(rootGateListProblems([join(dir, "src")], [], dir)).toEqual([]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("the gate's lists are non-empty and the exclusions carry reasons", () => {
		expect(ROOT_GATE_FILES.length).toBeGreaterThan(0);
		expect(ROOT_GATE_HEAVY_FILES.length).toBeGreaterThan(0);
		expect(ROOT_GATE_FILTERED.length).toBeGreaterThan(0);
		for (const reason of Object.values(ROOT_GATE_EXCLUDED))
			expect(reason.length).toBeGreaterThan(10);
	});
});

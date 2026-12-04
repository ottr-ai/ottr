import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	ROOT_GATE_EXCLUDED,
	ROOT_GATE_FILES,
	ROOT_GATE_HEAVY_FILES,
} from "../src/rootTestGate.ts";
import { rootGateListProblems } from "./check-root-test-list.ts";

describe("root test list drift check", () => {
	test("a root-gated file outside the list and the exclusions fails the check", () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-rootgate-list-"));
		try {
			mkdirSync(dir, { recursive: true });
			writeFileSync(
				join(dir, "newRootThing.test.ts"),
				'test.skipIf(process.getuid?.() !== 0)("new root fixture", () => {});\n',
			);
			const problems = rootGateListProblems(dir);
			expect(problems).toHaveLength(1);
			expect(problems[0]).toContain("src/newRootThing.test.ts");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a file the gate lists or excludes with a reason passes", () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-rootgate-list-"));
		try {
			mkdirSync(dir, { recursive: true });
			writeFileSync(
				join(dir, "turnUid.test.ts"),
				"const isRoot = process.getuid?.() === 0;\nconst rootTest = isRoot ? test : test.skip;\n",
			);
			const first = rootGateListProblems(dir);
			expect(first).toEqual([]);
			const excluded = Object.keys(ROOT_GATE_EXCLUDED)[0] ?? "";
			if (excluded === "") throw new Error("the exclusions map is empty");
			writeFileSync(
				join(dir, excluded.slice("src/".length)),
				"const isRoot = 0;\n",
			);
			expect(rootGateListProblems(dir)).toEqual([]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("the gate's lists are non-empty and the exclusions carry reasons", () => {
		expect(ROOT_GATE_FILES.length).toBeGreaterThan(0);
		expect(ROOT_GATE_HEAVY_FILES.length).toBeGreaterThan(0);
		for (const reason of Object.values(ROOT_GATE_EXCLUDED))
			expect(reason.length).toBeGreaterThan(10);
	});
});

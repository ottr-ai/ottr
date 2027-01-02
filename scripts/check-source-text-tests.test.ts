import { afterAll, describe, expect, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "../src/test/properties.ts";
import {
	main,
	mutatePatterns,
	testFiles,
	unguardedReads,
} from "./check-source-text-tests.ts";

// Built from parts so this file's own fixtures never read as a guarded or an
// unguarded source-text read to the scan that runs over it.
const READ = ["readFile", "Sync("].join("");
const MARKER = ["stry", "MutAct_"].join("");
const TURN = [["src/turn.ts"]];

describe("unguardedReads", () => {
	test("flags a test-dir read of a mutated file", () => {
		const src = `const t = ${READ}join(import.meta.dir, "turn.ts"), "utf8");`;
		expect(unguardedReads(src, "src/x.test.ts", TURN)).toEqual(["src/turn.ts"]);
	});

	test("the instrumenter marker guards the file", () => {
		const src = `const t = ${READ}join(import.meta.dir, "turn.ts"));\nt.includes("${MARKER}9fa48(");`;
		expect(unguardedReads(src, "src/x.test.ts", TURN)).toEqual([]);
	});

	test("a git show read guards only the path it names", () => {
		const read = `${READ}join(import.meta.dir, "turn.ts"));`;
		const show = (path: string) =>
			`${read}\nexecFileSync("git", ["show", "HEAD:${path}"]);`;
		expect(unguardedReads(show("src/turn.ts"), "src/x.test.ts", TURN)).toEqual(
			[],
		);
		expect(unguardedReads(show("src/store.ts"), "src/x.test.ts", TURN)).toEqual(
			["src/turn.ts"],
		);
	});

	test("a path no mutate set owns passes", () => {
		const src = `${READ}join(import.meta.dir, "turn.ts"));`;
		const rest = [["src/**/*.ts", "!src/turn.ts"]];
		expect(unguardedReads(src, "src/x.test.ts", rest)).toEqual([]);
	});

	test("a read under a fixture dir names no repo path", () => {
		const src = `const dir = mkdtempSync("x");\n${READ}join(dir, "src", "turn.ts"));`;
		expect(unguardedReads(src, "src/x.test.ts", TURN)).toEqual([]);
	});

	test("resolves declared names, URLs, root-relative literals and Bun.file text", () => {
		const viaName = `const ROOT = join(import.meta.dir, "..");\nconst P = join(ROOT, "src", "turn.ts");\n${READ}P, "utf8");`;
		expect(unguardedReads(viaName, "scripts/x.test.ts", TURN)).toEqual([
			"src/turn.ts",
		]);
		const viaUrl = `${READ}new URL("../src/turn.ts", import.meta.url));`;
		expect(unguardedReads(viaUrl, "scripts/x.test.ts", TURN)).toEqual([
			"src/turn.ts",
		]);
		const rootLiteral = `${READ}"src/turn.ts");`;
		expect(unguardedReads(rootLiteral, "scripts/x.test.ts", TURN)).toEqual([
			"src/turn.ts",
		]);
		const file = `await Bun.file(join(import.meta.dir, "turn.ts"))`;
		expect(unguardedReads(`${file}.text();`, "src/x.test.ts", TURN)).toEqual([
			"src/turn.ts",
		]);
		expect(unguardedReads(`${file}.size;`, "src/x.test.ts", TURN)).toEqual([]);
	});
});

describe("mutatePatterns", () => {
	test("reads the literal array, comments skipped; null without a key; throws on a non-literal", () => {
		const text = `export default {\n  mutate: [\n    "src/a.ts",\n    // don't mutate b ] here\n    "!src/b.ts",\n  ],\n};`;
		expect(mutatePatterns(text, "c")).toEqual(["src/a.ts", "!src/b.ts"]);
		expect(mutatePatterns("export default {};", "c")).toBeNull();
		expect(() => mutatePatterns("  mutate: base.mutate,", "c")).toThrow(
			"c: mutate is not a literal array",
		);
	});

	test("the real turn config mutates src/turn.ts and src/workCheck.ts", () => {
		const text = readFileSync(
			join(import.meta.dir, "..", "stryker.turn.config.mjs"),
			"utf8",
		);
		expect(mutatePatterns(text, "stryker.turn.config.mjs")).toEqual([
			"src/turn.ts",
			"src/workCheck.ts",
		]);
	});

	test("round-trips any array of glob strings", async () => {
		const glob = fc.stringMatching(/^[!]?[a-z0-9/*._[\]{},-]{1,24}$/);
		await fc.assert(
			fc.property(fc.array(glob, { maxLength: 6 }), (globs) => {
				const text = `export default {\n  mutate: [${globs.map((g) => JSON.stringify(g)).join(", ")}],\n  x: 1,\n};`;
				expect(mutatePatterns(text, "c")).toEqual(globs);
			}),
		);
	});
});

describe("main", () => {
	const roots: string[] = [];
	afterAll(() => {
		for (const root of roots) rmSync(root, { recursive: true, force: true });
	});
	const tree = (testBody: string): string => {
		const root = mkdtempSync(join(tmpdir(), "ott-srctext-"));
		roots.push(root);
		mkdirSync(join(root, "src", "deep"), { recursive: true });
		mkdirSync(join(root, "node_modules", "p"), { recursive: true });
		writeFileSync(
			join(root, "stryker.turn.config.mjs"),
			`export default {\n  mutate: ["src/turn.ts"],\n};\n`,
		);
		writeFileSync(join(root, "src", "deep", "a.test.ts"), testBody);
		// node_modules is never scanned.
		writeFileSync(
			join(root, "node_modules", "p", "b.test.ts"),
			`${READ}"src/turn.ts");`,
		);
		return root;
	};

	test("exits 1 on an unguarded read and 0 on a clean tree", () => {
		const bad = tree(`${READ}join(import.meta.dir, "..", "turn.ts"));`);
		expect(testFiles(bad)).toEqual(["src/deep/a.test.ts"]);
		expect(main(bad)).toBe(1);
		const good = tree(`${READ}join(import.meta.dir, "..", "x.ts"));`);
		expect(main(good)).toBe(0);
	});
});

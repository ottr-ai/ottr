import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import fc from "../src/test/properties.ts";
import {
	envFingerprint,
	importClosure,
	preloadFiles,
	pruneIncrementalCache,
	sidecarFile,
	writeSidecarAfterRun,
} from "./stryker-cache-guard.mjs";

const CACHE = "reports/stryker-incremental-store.json";
const SIDECAR = "reports/stryker-incremental-store.guard.json";
const ENV = "env-a";
const MUTATED = ["src/a.ts", "src/b.ts"];
const TESTS = ["src/a.test.ts", "src/b.test.ts"];

type Report = {
	schemaVersion: string;
	files: Record<string, unknown>;
	testFiles: Record<string, unknown>;
};
type Sidecar = { version: number; env: string; files: Record<string, string> };

let root = "";

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "ottr-cache-guard-"));
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

function put(rel: string, text: string): void {
	mkdirSync(dirname(join(root, rel)), { recursive: true });
	writeFileSync(join(root, rel), text);
}

function read(rel: string): string {
	return readFileSync(join(root, rel), "utf8");
}

function readReport(): Report {
	return JSON.parse(read(CACHE)) as Report;
}

function readSidecar(): Sidecar {
	return JSON.parse(read(SIDECAR)) as Sidecar;
}

/** A project tree: two mutated files, two test files, a helper chain that
 *  a.test.ts reaches through index and `../` extensionless resolution, and a
 *  bunfig preload with its own import. */
function writeTree(): void {
	put(
		"bunfig.toml",
		[
			"[install]",
			'# preload = ["./src/not-a-preload.ts"]',
			"[test]",
			"preload = [",
			'\t# "./src/test/commented.ts",',
			'\t"./src/test/setup.ts",',
			"]",
			"",
		].join("\n"),
	);
	put("src/test/setup.ts", 'import "./env.ts";\n');
	put("src/test/env.ts", "export const env = 1;\n");
	put("src/a.ts", "export const a = (x: number) => x > 1;\n");
	put("src/b.ts", "export const b = (x: number) => x < 1;\n");
	put("src/shared/data.ts", "export const data = [1, 2];\n");
	put("src/helpers/index.ts", 'export { data } from "../shared/data";\n');
	put(
		"src/a.test.ts",
		[
			'import { expect, test } from "bun:test";',
			'import { a } from "./a.ts";',
			'import { data } from "./helpers";',
			"",
			"const limit = data.length;",
			"",
			'test("t", () => {',
			"\texpect(a(limit)).toBe(true);",
			"});",
			"",
		].join("\n"),
	);
	put(
		"src/b.test.ts",
		[
			'import { expect, test } from "bun:test";',
			'import { b } from "./b.ts";',
			"",
			'test("t", () => {',
			"\texpect(b(0)).toBe(true);",
			"});",
			"",
		].join("\n"),
	);
}

/** A Stryker incremental report for the current tree, in Stryker's shape. */
function reportFor(testFiles: string[] = TESTS): Report {
	return {
		schemaVersion: "2",
		files: Object.fromEntries(
			MUTATED.map((file) => [
				file,
				{
					language: "typescript",
					source: read(file),
					mutants: [
						{
							id: "1",
							mutatorName: "EqualityOperator",
							replacement: "x >= 1",
							status: "Survived",
							location: {
								start: { line: 1, column: 30 },
								end: { line: 1, column: 35 },
							},
						},
					],
				},
			]),
		),
		testFiles: Object.fromEntries(
			testFiles.map((file) => [
				file,
				{
					source: read(file),
					tests: [
						{
							id: "0",
							name: `${file} > t`,
							location: { start: { line: 5, column: 1 } },
						},
					],
				},
			]),
		),
	};
}

/** The tree, its cache, and the sidecar that a finished run leaves. */
function seed(report: () => Report = () => reportFor()): void {
	writeTree();
	put(CACHE, JSON.stringify(report()));
	const written = writeSidecarAfterRun({
		root,
		incrementalFile: CACHE,
		env: ENV,
		hashes: new Map(),
		startedAtMs: 0,
	});
	expect(written).toBe(true);
}

function prune(env = ENV) {
	return pruneIncrementalCache({
		root,
		incrementalFile: CACHE,
		configFile: join(root, "stryker.store.config.mjs"),
		env,
	});
}

const A_CLOSURE = [
	"src/a.test.ts",
	"src/a.ts",
	"src/helpers/index.ts",
	"src/shared/data.ts",
];
const ALL_FILES = [
	...A_CLOSURE,
	"src/b.test.ts",
	"src/b.ts",
	"src/test/env.ts",
	"src/test/setup.ts",
].sort();

describe("sidecarFile", () => {
	test("puts .guard before .json, so the board's cache pattern keeps the pair", () => {
		expect(sidecarFile(CACHE)).toBe(SIDECAR);
	});
});

describe("pruneIncrementalCache", () => {
	test("without a cache file the guard does nothing", () => {
		writeTree();
		const result = prune();
		expect(result.action).toBe("none");
		expect(existsSync(join(root, SIDECAR))).toBe(false);
	});

	test("a cache without a sidecar starts cold: cache and sidecar are deleted", () => {
		writeTree();
		put(CACHE, JSON.stringify(reportFor()));
		const result = prune();
		expect(result).toMatchObject({ action: "cold", reason: "no sidecar" });
		expect(existsSync(join(root, CACHE))).toBe(false);
		expect(existsSync(join(root, SIDECAR))).toBe(false);
	});

	test("an unreadable sidecar or another sidecar version starts cold", () => {
		for (const text of ["{not json", JSON.stringify({ version: 2 })]) {
			seed();
			put(SIDECAR, text);
			const result = prune();
			expect(result).toMatchObject({
				action: "cold",
				reason: "unreadable sidecar",
			});
			expect(existsSync(join(root, CACHE))).toBe(false);
			expect(existsSync(join(root, SIDECAR))).toBe(false);
		}
	});

	test("an unreadable cache starts cold", () => {
		seed();
		put(CACHE, "{truncated");
		expect(prune().action).toBe("cold");
		expect(existsSync(join(root, CACHE))).toBe(false);
		expect(existsSync(join(root, SIDECAR))).toBe(false);
	});

	test("a changed environment starts cold", () => {
		seed();
		const result = prune("env-b");
		expect(result).toMatchObject({
			action: "cold",
			reason: "environment changed",
		});
		expect(existsSync(join(root, CACHE))).toBe(false);
		expect(existsSync(join(root, SIDECAR))).toBe(false);
	});

	test("an unchanged tree keeps the cache byte for byte and writes the sidecar again", () => {
		seed();
		const before = read(CACHE);
		const sidecar = readSidecar();
		put(
			SIDECAR,
			JSON.stringify({
				...sidecar,
				files: { ...sidecar.files, "gone.ts": "x" },
			}),
		);
		const result = prune();
		expect(result.action).toBe("kept");
		expect(result.droppedFiles).toEqual([]);
		expect(result.droppedTestFiles).toEqual([]);
		expect(read(CACHE)).toBe(before);
		const after = readSidecar();
		expect(after.version).toBe(1);
		expect(after.env).toBe(ENV);
		expect(Object.keys(after.files)).toEqual(ALL_FILES);
	});

	test("an edited mutated file drops its own entry and the test files that import it", () => {
		seed();
		const kept = readReport().files["src/a.ts"];
		put("src/b.ts", "export const b = (x: number) => x <= 1;\n");
		const result = prune();
		expect(result.action).toBe("pruned");
		expect(result.droppedFiles).toEqual(["src/b.ts"]);
		expect(result.droppedTestFiles).toEqual(["src/b.test.ts"]);
		const report = readReport();
		expect(Object.keys(report.files)).toEqual(["src/a.ts"]);
		expect(report.files["src/a.ts"]).toEqual(kept);
		expect(Object.keys(report.testFiles)).toEqual(["src/a.test.ts"]);
		expect(report.schemaVersion).toBe("2");
	});

	test("an edited helper that a test reaches transitively drops only that test file", () => {
		seed();
		put("src/shared/data.ts", "export const data = [1, 2, 3];\n");
		const result = prune();
		expect(result.action).toBe("pruned");
		expect(result.droppedFiles).toEqual([]);
		expect(result.droppedTestFiles).toEqual(["src/a.test.ts"]);
		expect(Object.keys(readReport().testFiles)).toEqual(["src/b.test.ts"]);
	});

	test("an edit of a test file outside every test body drops that test file", () => {
		seed();
		put(
			"src/a.test.ts",
			read("src/a.test.ts").replace(
				"const limit = data.length;",
				"const limit = data.length + 1;",
			),
		);
		const result = prune();
		expect(result.droppedTestFiles).toEqual(["src/a.test.ts"]);
		expect(Object.keys(readReport().testFiles)).toEqual(["src/b.test.ts"]);
	});

	test("an edited preload import drops every test file", () => {
		seed();
		put("src/test/env.ts", "export const env = 2;\n");
		const result = prune();
		expect(result.droppedFiles).toEqual([]);
		expect(result.droppedTestFiles).toEqual(TESTS);
		expect(readReport().testFiles).toEqual({});
	});

	test("a test file that now imports a file the sidecar never saw is dropped", () => {
		seed();
		put("src/extra.ts", "export const extra = 1;\n");
		put("src/b.test.ts", `import "./extra.ts";\n${read("src/b.test.ts")}`);
		// Record b.test.ts's new hash, so only the unseen import can drop it.
		const sidecar = readSidecar();
		sidecar.files["src/b.test.ts"] = createHash("sha256")
			.update(readFileSync(join(root, "src/b.test.ts")))
			.digest("hex");
		put(SIDECAR, JSON.stringify(sidecar));
		expect(prune().droppedTestFiles).toEqual(["src/b.test.ts"]);
	});

	test('the test file key "" is always dropped', () => {
		seed(() => {
			const report = reportFor();
			report.testFiles[""] = { tests: [{ id: "9", name: "orphan" }] };
			return report;
		});
		const result = prune();
		expect(result.action).toBe("pruned");
		expect(result.droppedTestFiles).toEqual([""]);
		expect(Object.keys(readReport().testFiles)).toEqual(TESTS);
	});
});

describe("writeSidecarAfterRun", () => {
	test("writes only when Stryker wrote the cache at or after the run start", () => {
		writeTree();
		put(CACHE, JSON.stringify(reportFor()));
		utimesSync(join(root, CACHE), 1_700_000_000, 1_700_000_000);
		const args = {
			root,
			incrementalFile: CACHE,
			env: ENV,
			hashes: new Map<string, string | null>(),
		};
		expect(
			writeSidecarAfterRun({ ...args, startedAtMs: 1_700_000_000_001 }),
		).toBe(false);
		expect(existsSync(join(root, SIDECAR))).toBe(false);
		expect(
			writeSidecarAfterRun({ ...args, startedAtMs: 1_700_000_000_000 }),
		).toBe(true);
		expect(existsSync(join(root, SIDECAR))).toBe(true);
	});

	test("does nothing without a cache file", () => {
		expect(
			writeSidecarAfterRun({
				root,
				incrementalFile: CACHE,
				env: ENV,
				hashes: new Map(),
				startedAtMs: 0,
			}),
		).toBe(false);
	});

	test("covers a test file that the run added to the cache", () => {
		seed();
		const result = prune();
		expect(result.action).toBe("kept");
		put("src/c.test.ts", 'import { b } from "./b.ts";\nvoid b;\n');
		put(CACHE, JSON.stringify(reportFor([...TESTS, "src/c.test.ts"])));
		expect(
			writeSidecarAfterRun({
				root,
				incrementalFile: CACHE,
				env: result.env,
				hashes: result.hashes,
				startedAtMs: 0,
			}),
		).toBe(true);
		expect(Object.keys(readSidecar().files)).toContain("src/c.test.ts");
		const next = prune();
		expect(next.action).toBe("kept");
	});
});

describe("envFingerprint", () => {
	test("changes when bun.lock changes and is stable otherwise", () => {
		put("bun.lock", "lock-a\n");
		put("stryker.store.config.mjs", "export default {};\n");
		const config = join(root, "stryker.store.config.mjs");
		const first = envFingerprint(root, config);
		expect(first).toMatch(/^[0-9a-f]{64}$/);
		expect(envFingerprint(root, config)).toBe(first);
		put("bun.lock", "lock-b\n");
		expect(envFingerprint(root, config)).not.toBe(first);
		put("bun.lock", "lock-a\n");
		expect(envFingerprint(root, config)).toBe(first);
	});
});

describe("preloadFiles", () => {
	test("reads the quoted ./ entries of the preload array and skips comments", () => {
		writeTree();
		expect(preloadFiles(root)).toEqual(["src/test/setup.ts"]);
	});

	test("is empty without a bunfig.toml", () => {
		expect(preloadFiles(root)).toEqual([]);
	});
});

describe("importClosure", () => {
	test("follows every import syntax and skips packages, missing files and paths outside root", () => {
		const repo = join(root, "repo");
		const at = (rel: string, text: string) => put(join("repo", rel), text);
		put("outside.ts", "export const out = 1;\n");
		at(
			"src/main.ts",
			[
				'import { a } from "./a.ts";',
				'import type { B } from "./b";',
				'export { c } from "./c.ts";',
				"export * from './d.ts';",
				'import "./e.ts";',
				'const f = await import("./f.ts");',
				'const g = require("./g.ts");',
				'import data from "./data.json";',
				'import fc from "fast-check";',
				'import { out } from "../../outside.ts";',
				'import { gone } from "./missing.ts";',
				'import { vendored } from "./node_modules/pkg/index.js";',
				"",
			].join("\n"),
		);
		at("src/a.ts", 'import { main } from "./main.ts";\n');
		for (const name of ["b", "c", "d", "e", "f", "g", "h"]) {
			at(`src/${name}.ts`, `export const ${name} = 1;\n`);
		}
		// A resolved non-script file is in the closure but is not scanned.
		at("src/data.json", JSON.stringify({ text: "import './h.ts'" }));
		at("src/node_modules/pkg/index.js", "export const vendored = 1;\n");
		expect(importClosure(repo, "src/main.ts")).toEqual([
			"src/a.ts",
			"src/b.ts",
			"src/c.ts",
			"src/d.ts",
			"src/data.json",
			"src/e.ts",
			"src/f.ts",
			"src/g.ts",
			"src/main.ts",
		]);
	});

	test("resolves index files and extensionless ../ specifiers", () => {
		writeTree();
		expect(importClosure(root, "src/a.test.ts")).toEqual(A_CLOSURE);
	});

	test("a missing start file is its own closure", () => {
		expect(importClosure(root, "src/none.test.ts")).toEqual([
			"src/none.test.ts",
		]);
	});

	const SYNTAX: ((specifier: string) => string)[] = [
		(s) => `import { x } from "${s}";`,
		(s) => `import type { T } from "${s}";`,
		(s) => `export { x } from "${s}";`,
		(s) => `export * from '${s}';`,
		(s) => `import "${s}";`,
		(s) => `void import("${s}");`,
		(s) => `require("${s}");`,
	];
	const fileOf = (i: number) => `d${i % 3}/f${i}.ts`;

	test("equals the reachable set of the import graph (property)", async () => {
		let run = 0;
		const graph = fc.integer({ min: 1, max: 8 }).chain((n) =>
			fc.array(
				fc.array(
					fc.record({
						to: fc.nat(n - 1),
						syntax: fc.constantFrom(...SYNTAX),
						bare: fc.boolean(),
					}),
					{ maxLength: 4 },
				),
				{ minLength: n, maxLength: n },
			),
		);
		await fc.assert(
			fc.property(graph, (edges) => {
				run++;
				const dir = join(root, `run-${run}`);
				for (const [i, out] of edges.entries()) {
					const from = fileOf(i);
					const lines = out.map(({ to, syntax, bare }) => {
						let spec = posix.relative(posix.dirname(from), fileOf(to));
						if (!spec.startsWith("..")) spec = `./${spec}`;
						if (bare) spec = spec.replace(/\.ts$/, "");
						return syntax(spec);
					});
					const abs = join(dir, from);
					mkdirSync(dirname(abs), { recursive: true });
					writeFileSync(abs, `${lines.join("\n")}\n`);
				}
				const reached = new Set([0]);
				const queue = [0];
				for (let i = queue.shift(); i !== undefined; i = queue.shift()) {
					for (const { to } of edges[i] ?? []) {
						if (reached.has(to)) continue;
						reached.add(to);
						queue.push(to);
					}
				}
				const expected = [...reached].map(fileOf).sort();
				expect(importClosure(dir, fileOf(0))).toEqual(expected);
			}),
		);
	});
});

// OTTR-1486 proof (docs/specs/mutation-cache.md, "Rerun rules" and "Cache guard"): runs
// REAL Stryker (incremental mode, @hughescr/stryker-bun-runner, perTest coverage) on a tiny
// fixture outside the repository and pins which mutants run again after each edit, once
// with Stryker's own incremental diff (raw) and once with scripts/stryker-cache-guard.mjs
// (guarded). Every Stryker run takes seconds, so the default `bun test` skips this file.
// Operator command:
//
//     OTTR_TEST_STRYKER_PROOF=1 bun test --timeout=300000 scripts/stryker-incremental.proof.test.ts
//
// How a rerun is seen: the fixture tests log process.env.__STRYKER_ACTIVE_MUTANT__ from a
// beforeEach hook into FX_LOG, and each logged id maps through the run's own incremental
// report to a "<line>:<column> <mutatorName>(<replacement>)" key. A mutant that Stryker
// reused from the cache runs no test, so its id is not in the log.

import { afterAll, describe, expect, test } from "bun:test";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describeWhen } from "../src/test/describeWhen.ts";

const REPO = join(import.meta.dir, "..");
const REPORT = "reports/stryker-incremental-fx.json";
const SIDECAR = "reports/stryker-incremental-fx.guard.json";
const GUARD_LINE = `stryker-cache-guard: ${REPORT}:`;
const CASE_TIMEOUT_MS = 120_000;

type Mode = "raw" | "guarded";

// Mutant keys of src/calc.ts at baseline (measured on a real run).
const ADD_BLOCK = "3:51 BlockStatement({})";
const ADD_ARITH = "4:9 ArithmeticOperator(a - b)";
const LABEL_BLOCK = "7:42 BlockStatement({})";
const LABEL_TRUE = "8:9 ConditionalExpression(true)";
const LABEL_FALSE = "8:9 ConditionalExpression(false)";
const LABEL_GE = "8:9 EqualityOperator(n >= 0)";
const LABEL_LE = "8:9 EqualityOperator(n <= 0)";
const LABEL_THEN = '8:17 StringLiteral("")';
const LABEL_ELSE = '8:26 StringLiteral("")';
const SCALED_BLOCK = "11:43 BlockStatement({})";
const SCALED_TRUE = "12:9 ConditionalExpression(true)";
const SCALED_FALSE = "12:9 ConditionalExpression(false)";
const SCALED_GE = "12:9 EqualityOperator(scale(n) >= 10)";
const SCALED_LE = "12:9 EqualityOperator(scale(n) <= 10)";

const LABEL_LINE = [LABEL_TRUE, LABEL_FALSE, LABEL_GE, LABEL_LE];
const ADD = [ADD_BLOCK, ADD_ARITH];
const CALC_TEST = [...ADD, LABEL_BLOCK, ...LABEL_LINE, LABEL_THEN];
const SCALED = [SCALED_BLOCK, SCALED_TRUE, SCALED_FALSE, SCALED_GE, SCALED_LE];
// label(1) never reaches the else branch, so LABEL_ELSE stays NoCoverage.
const ALL_COVERED = [...CALC_TEST, ...SCALED];
const ALL_KEYS = [...ALL_COVERED, LABEL_ELSE];

/** The keys after a line was inserted before `fromLine`: later mutants move down. */
function shiftKeys(keys: string[], fromLine: number, by: number): string[] {
	return keys.map((key) => {
		const line = Number(key.slice(0, key.indexOf(":")));
		return line >= fromLine
			? `${line + by}${key.slice(key.indexOf(":"))}`
			: key;
	});
}

function sorted(keys: string[]): string[] {
	return [...new Set(keys)].sort();
}

const FIXTURE_FILES: Record<string, string> = {
	"record.ts": [
		'import { appendFileSync } from "node:fs";',
		"export function record(): void {",
		"\tconst id = process.env.__STRYKER_ACTIVE_MUTANT__;",
		"\tif (id !== undefined && process.env.FX_LOG) appendFileSync(process.env.FX_LOG, `${id}\\n`);",
		"}",
		"",
	].join("\n"),
	"src/helper.ts":
		"export function scale(n: number): number {\n\treturn n * 2;\n}\n",
	"src/calc.ts": [
		'import { scale } from "./helper.ts";',
		"",
		"export function add(a: number, b: number): number {",
		"\treturn a + b;",
		"}",
		"",
		"export function label(n: number): string {",
		'\treturn n > 0 ? "item" : "item";',
		"}",
		"",
		"export function scaled(n: number): number {",
		"\treturn scale(n) > 10 ? 1 : 0;",
		"}",
		"",
	].join("\n"),
	"src/calc.test.ts": [
		'import { beforeEach, expect, test } from "bun:test";',
		'import { add, label } from "./calc.ts";',
		'import { record } from "../record.ts";',
		"beforeEach(record);",
		"",
		'test("add sums", () => {',
		"\texpect(add(2, 3)).toBe(5);",
		"});",
		"",
		'test("label names", () => {',
		'\texpect(label(1)).toBe("item");',
		"});",
		"",
	].join("\n"),
	"src/scaled.test.ts": [
		'import { beforeEach, expect, test } from "bun:test";',
		'import { record } from "../record.ts";',
		'import { label, scaled } from "./calc.ts";',
		"",
		"beforeEach(record);",
		"",
		'test("scaled is a number", () => {',
		'\tif (process.env.FX_VARY === "1") label(1);',
		"\texpect(scaled(1)).toBe(0);",
		"});",
		"",
	].join("\n"),
	"bun.lock": "fixture lock v1\n",
};

function strykerConfig(mode: Mode, sandbox: string): string {
	const guard = pathToFileURL(join(REPO, "scripts", "stryker-cache-guard.mjs"));
	const incremental =
		mode === "raw"
			? [
					"\tincremental: true,",
					`\tincrementalFile: ${JSON.stringify(REPORT)},`,
				]
			: ['\t...incrementalCache("fx", import.meta.url),'];
	return [
		...(mode === "guarded"
			? [`import { incrementalCache } from ${JSON.stringify(guard.href)};`, ""]
			: []),
		"export default {",
		'\tplugins: ["@hughescr/stryker-bun-runner"],',
		'\ttestRunner: "bun",',
		'\tcoverageAnalysis: "perTest",',
		'\tmutate: ["src/calc.ts"],',
		...incremental,
		'\treporters: ["clear-text"],',
		"\tconcurrency: 2,",
		'\ttsconfigFile: "no-tsconfig-rewrite.json",',
		`\ttempDirName: ${JSON.stringify(sandbox)},`,
		"};",
		"",
	].join("\n");
}

/** Replaces exactly one occurrence of `from`; a missing needle is a broken case, not a no-op. */
function editFile(dir: string, rel: string, from: string, to: string): void {
	const path = join(dir, rel);
	const text = readFileSync(path, "utf8");
	const at = text.indexOf(from);
	if (at < 0 || text.indexOf(from, at + 1) >= 0) {
		throw new Error(`${rel}: expected exactly one ${JSON.stringify(from)}`);
	}
	writeFileSync(path, text.slice(0, at) + to + text.slice(at + from.length));
}

interface ReportMutant {
	id: string;
	mutatorName: string;
	replacement: string;
	status: string;
	location: { start: { line: number; column: number } };
}

interface RunResult {
	/** Sorted keys of the mutants whose tests ran in this run. */
	rerun: string[];
	/** Final status of every mutant in the run's report, by key. */
	status: Map<string, string>;
	stdout: string;
	tail: string;
}

function mutantKey(m: ReportMutant): string {
	return `${m.location.start.line}:${m.location.start.column} ${m.mutatorName}(${m.replacement})`;
}

let parent: string | undefined;

function proofParent(): string {
	parent ??= mkdtempSync(join(tmpdir(), "ottr-stryker-proof-"));
	return parent;
}

function runStryker(dir: string, label: string, vary: boolean): RunResult {
	const log = join(proofParent(), `${label}.log`);
	rmSync(log, { force: true });
	const env: Record<string, string | undefined> = {
		...process.env,
		FX_LOG: log,
	};
	if (vary) env.FX_VARY = "1";
	else delete env.FX_VARY;
	const proc = Bun.spawnSync(
		[join(dir, "node_modules", ".bin", "stryker"), "run"],
		{
			cwd: dir,
			env,
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	const stdout = `${proc.stdout.toString()}\n${proc.stderr.toString()}`;
	const tail = `exit ${proc.exitCode}; output tail:\n${stdout.split("\n").slice(-40).join("\n")}`;
	const reportPath = join(dir, REPORT);
	expect(existsSync(reportPath), `${label}: no ${REPORT}\n${tail}`).toBe(true);
	const report = JSON.parse(readFileSync(reportPath, "utf8")) as {
		files: Record<string, { mutants: ReportMutant[] }>;
	};
	const byId = new Map<string, ReportMutant>();
	for (const file of Object.values(report.files)) {
		for (const m of file.mutants) byId.set(String(m.id), m);
	}
	const ids = existsSync(log)
		? readFileSync(log, "utf8")
				.split("\n")
				.filter((line) => line !== "")
		: [];
	const rerun = sorted(
		ids.map((id) => {
			const m = byId.get(id);
			return m === undefined ? `?unknown mutant id ${id}` : mutantKey(m);
		}),
	);
	const status = new Map<string, string>();
	for (const m of byId.values()) status.set(mutantKey(m), m.status);
	return { rerun, status, stdout, tail };
}

const warmDirs = new Map<Mode, string>();

/** One cold run per mode on a fresh fixture; every case copies the warm result. */
function warmFixture(mode: Mode): { dir: string; baseline?: RunResult } {
	const known = warmDirs.get(mode);
	if (known !== undefined) return { dir: known };
	const dir = join(proofParent(), `${mode}-warm`);
	mkdirSync(join(dir, "src"), { recursive: true });
	symlinkSync(join(REPO, "node_modules"), join(dir, "node_modules"), "dir");
	for (const [rel, text] of Object.entries(FIXTURE_FILES)) {
		writeFileSync(join(dir, rel), text);
	}
	// One sandbox parent for every copy of a mode: the config text is part of the guard's
	// environment hash, so a per-case path would make every guarded case cold.
	const sandbox = join(proofParent(), `sandbox-${mode}`);
	writeFileSync(join(dir, "stryker.config.mjs"), strykerConfig(mode, sandbox));
	const baseline = runStryker(dir, `${mode}-warm`, false);
	warmDirs.set(mode, dir);
	return { dir, baseline };
}

interface Case {
	name: string;
	edit?: (dir: string) => void;
	vary?: boolean;
	raw: string[];
	guarded: string[];
	/** A verdict that the edit makes wrong: raw keeps the cached status, the guard fixes it. */
	stale?: { key: string; raw: string; guarded: string };
	/** A text that the guarded run's guard line must hold. */
	guardLog?: string;
}

const CASES: Case[] = [
	{ name: "none", raw: [], guarded: [], guardLog: "kept" },
	{
		name: "mutated-line",
		edit: (dir) =>
			editFile(dir, "src/calc.ts", '? "item" : "item"', '? "item" : "none"'),
		raw: [LABEL_BLOCK],
		guarded: ALL_COVERED,
		stale: { key: LABEL_FALSE, raw: "Survived", guarded: "Killed" },
		guardLog: "pruned",
	},
	{
		name: "unrelated-line",
		edit: (dir) =>
			editFile(
				dir,
				"src/calc.ts",
				'import { scale } from "./helper.ts";\n',
				'import { scale } from "./helper.ts";\nconst unused = 1;\n',
			),
		raw: [],
		guarded: shiftKeys(ALL_COVERED, 2, 1),
		guardLog: "pruned",
	},
	{
		name: "covering-test",
		edit: (dir) =>
			editFile(
				dir,
				"src/calc.test.ts",
				'\texpect(label(1)).toBe("item");',
				'\texpect(label(1)).toBe("item");\n\texpect(label(0)).toBe("item");',
			),
		raw: [LABEL_BLOCK, ...LABEL_LINE, LABEL_THEN, LABEL_ELSE],
		guarded: [...CALC_TEST, LABEL_ELSE],
		guardLog: "pruned",
	},
	{
		name: "killing-test",
		edit: (dir) =>
			editFile(
				dir,
				"src/calc.test.ts",
				"expect(add(2, 3)).toBe(5)",
				"expect(add(2, 2)).toBe(4)",
			),
		raw: ADD,
		guarded: CALC_TEST,
		guardLog: "pruned",
	},
	{
		name: "other-test",
		edit: (dir) =>
			editFile(
				dir,
				"src/scaled.test.ts",
				"expect(scaled(1)).toBe(0)",
				"expect(scaled(2)).toBe(0)",
			),
		raw: SCALED,
		guarded: SCALED,
		guardLog: "pruned",
	},
	{
		// The runner reports each test start one line late, so the diff credits the title line
		// to the test above it.
		name: "test-title-line",
		edit: (dir) =>
			editFile(
				dir,
				"src/calc.test.ts",
				'test("label names", () => {',
				'test("label names", async () => {',
			),
		raw: ADD,
		guarded: CALC_TEST,
		guardLog: "pruned",
	},
	{
		name: "test-top-level",
		edit: (dir) =>
			editFile(
				dir,
				"src/calc.test.ts",
				"beforeEach(record);\n",
				"beforeEach(record);\nconst unusedTop = 2;\n",
			),
		raw: [],
		guarded: CALC_TEST,
		guardLog: "pruned",
	},
	{
		name: "imported-module",
		edit: (dir) => editFile(dir, "src/helper.ts", "n * 2", "n * 10"),
		raw: [],
		guarded: ALL_COVERED,
		stale: { key: SCALED_GE, raw: "Survived", guarded: "Killed" },
		guardLog: "pruned",
	},
	{
		name: "lockfile",
		edit: (dir) => writeFileSync(join(dir, "bun.lock"), "fixture lock v2\n"),
		raw: [],
		guarded: ALL_COVERED,
		guardLog: "cold (environment changed)",
	},
	{
		name: "coverage-varies",
		vary: true,
		raw: LABEL_LINE,
		guarded: LABEL_LINE,
		guardLog: "kept",
	},
];

function keyList(keys: string[]): string {
	return keys.length === 0 ? "(none)" : keys.join(", ");
}

describeWhen(process.env.OTTR_TEST_STRYKER_PROOF === "1")(
	"Stryker incremental reruns (OTTR-1486 proof)",
	() => {
		afterAll(() => {
			if (parent !== undefined)
				rmSync(parent, { recursive: true, force: true });
		});

		for (const mode of ["raw", "guarded"] as const) {
			describe(mode, () => {
				test(
					"warm baseline holds every fixture mutant",
					() => {
						const { dir, baseline } = warmFixture(mode);
						if (baseline === undefined)
							throw new Error("baseline already built");
						const keys = sorted([...baseline.status.keys()]);
						expect(
							keys,
							`baseline keys\nexpected: ${keyList(sorted(ALL_KEYS))}\nactual:   ${keyList(keys)}\n${baseline.tail}`,
						).toEqual(sorted(ALL_KEYS));
						expect(baseline.status.get(LABEL_ELSE), baseline.tail).toBe(
							"NoCoverage",
						);
						if (mode === "guarded") {
							expect(
								existsSync(join(dir, SIDECAR)),
								`no ${SIDECAR}\n${baseline.tail}`,
							).toBe(true);
						}
					},
					CASE_TIMEOUT_MS,
				);

				for (const c of CASES) {
					test(
						c.name,
						() => {
							const warm = warmFixture(mode).dir;
							const dir = join(proofParent(), `${mode}-${c.name}`);
							cpSync(warm, dir, { recursive: true, verbatimSymlinks: true });
							c.edit?.(dir);
							const run = runStryker(dir, `${mode}-${c.name}`, c.vary === true);
							const expected = sorted(c[mode]);
							expect(
								run.rerun,
								`${mode} ${c.name}: mutants that ran again\nexpected: ${keyList(expected)}\nactual:   ${keyList(run.rerun)}\n${run.tail}`,
							).toEqual(expected);
							if (c.stale !== undefined) {
								expect(
									run.status.get(c.stale.key),
									`${mode} ${c.name}: status of ${c.stale.key}\n${run.tail}`,
								).toBe(c.stale[mode]);
							}
							if (mode === "guarded") {
								const line = run.stdout
									.split("\n")
									.find((l) => l.includes(GUARD_LINE));
								expect(
									line,
									`${c.name}: no guard line\n${run.tail}`,
								).toBeDefined();
								if (c.guardLog !== undefined) {
									expect(line, run.tail).toContain(c.guardLog);
								}
							}
						},
						CASE_TIMEOUT_MS,
					);
				}
			});
		}
	},
);

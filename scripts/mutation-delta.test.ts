// Tests for the delta mutation gate: real git fixtures for the diff extraction,
// fakes for Stryker and the config loader, so no run ever imports a real config
// or spawns Stryker (docs/specs/mutation-delta.md, section 1).
import { afterAll, describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import fc from "../src/test/properties.ts";
import { gitExe } from "../src/worktree.ts";
import {
	addedRanges,
	cacheBreaker,
	configsFor,
	type DeltaDeps,
	type DeltaRange,
	type DeltaReport,
	gateRuns,
	loadConfigs,
	main,
	owns,
	type SpawnOpts,
	type SpawnResult,
	type StrykerConfig,
	verdict,
} from "./mutation-delta.ts";

const root = mkdtempSync(join(tmpdir(), "ottr-mutation-delta-"));
/** Every tmp report file the fakes planted, for afterAll to remove. */
const writtenReports: string[] = [];
afterAll(() => {
	rmSync(root, { recursive: true, force: true, maxRetries: 5 });
	for (const path of writtenReports) rmSync(path, { force: true });
});

/** git for fixtures with a throwaway identity — never a main() spawn. */
function must(cwd: string, ...args: string[]): string {
	const r = Bun.spawnSync(
		[
			gitExe(),
			"-c",
			"user.name=ott",
			"-c",
			"user.email=ott@example.invalid",
			"-c",
			"commit.gpgsign=false",
			...args,
		],
		{ cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true },
	);
	if (r.exitCode !== 0)
		throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
	return r.stdout.toString().trim();
}

const FOO_V1 = Array.from(
	{ length: 10 },
	(_, i) => `export const v${i + 1} = ${i + 1};\n`,
).join("");

let fixtures = 0;
/** A git repo with a base commit, then a head commit built by `head`. */
function repo(head: (dir: string) => void): {
	dir: string;
	base: string;
	head: string;
} {
	const dir = join(root, String(fixtures++));
	mkdirSync(join(dir, "src"), { recursive: true });
	mkdirSync(join(dir, "docs"), { recursive: true });
	writeFileSync(join(dir, "src", "foo.ts"), FOO_V1);
	writeFileSync(join(dir, "src", "foo.test.ts"), 'test("v1", () => {});\n');
	writeFileSync(join(dir, "docs", "note.md"), "note v1\n");
	must(dir, "init", "-q", "-b", "main");
	must(dir, "add", ".");
	must(dir, "commit", "-q", "-m", "base");
	const base = must(dir, "rev-parse", "HEAD");
	head(dir);
	must(dir, "add", ".");
	must(dir, "commit", "-q", "-m", "head");
	return { dir, base, head: must(dir, "rev-parse", "HEAD") };
}

/** The head commit under test: known lines of src/foo.ts plus a new file. */
function codeHead(dir: string): void {
	const lines = FOO_V1.split("\n").filter((l) => l !== "");
	lines.splice(2, 2, "const three = 3;", "const four = 4;", "const five = 5;");
	writeFileSync(join(dir, "src", "foo.ts"), `${lines.join("\n")}\n`);
	writeFileSync(join(dir, "src", "foo.test.ts"), 'test("v2", () => {});\n');
	writeFileSync(
		join(dir, "src", "new.ts"),
		"export const a = 1;\nexport const b = 2;\n",
	);
}

/** Docs and test files only: nothing a Stryker config owns. */
function docsHead(dir: string): void {
	writeFileSync(join(dir, "docs", "note.md"), "note v2\n");
	writeFileSync(join(dir, "src", "foo.test.ts"), 'test("v2", () => {});\n');
}

const codeRepo = repo(codeHead);
const docsOnly = repo(docsHead);

/** A head that edits src/foo.ts plus `extra`, a path that may break the caches. */
function codeRepoWith(extra: string) {
	return repo((dir) => {
		codeHead(dir);
		mkdirSync(join(dir, extra, ".."), { recursive: true });
		writeFileSync(join(dir, extra), "changed\n");
	});
}

/** The two cache files of one config, as the cache guard names them. */
const CACHES = [
	"stryker-incremental-stryker.fixturewide.json",
	"stryker-incremental-stryker.fixturewide.guard.json",
];

/** A fresh reports dir holding both cache files and one unrelated file. */
function seededReports(): string {
	const dir = mkdtempSync(join(root, "reports-"));
	for (const name of [...CACHES, "mutation.json"])
		writeFileSync(join(dir, name), "{}");
	return dir;
}

const wide: StrykerConfig = {
	path: "/cfg/stryker.fixturewide.config.mjs",
	name: "stryker.fixturewide",
	mutate: ["src/**/*.ts", "!**/*.test.ts"],
	ownTests: false,
};
const scope: StrykerConfig = {
	path: "/cfg/stryker.fixturescope.config.mjs",
	name: "stryker.fixturescope",
	mutate: ["src/turn.ts"],
	ownTests: false,
};

/** The json report file a wrapper config points its json reporter at. */
function reportFileOf(wrapper: string): string {
	const raw = /jsonReporter: \{ fileName: ("(?:[^"\\]|\\.)*") \}/.exec(
		wrapper,
	)?.[1];
	if (raw === undefined)
		throw new Error("wrapper config names no json report file");
	return JSON.parse(raw) as string;
}

/** Records a stryker spawn and answers with `body` written to the report file the
 * wrapper config (cmd[2]) points its json reporter at. */
function writeReport(cmd: string[], body: unknown, exitCode = 1): SpawnResult {
	const wrapper = cmd[2] ?? "";
	if (!wrapper.endsWith(".config.mjs"))
		throw new Error("no wrapper config in stryker argv");
	const path = reportFileOf(readFileSync(wrapper, "utf8"));
	writtenReports.push(path);
	// A string body lands in the file as-is, so a test can plant invalid JSON.
	writeFileSync(path, typeof body === "string" ? body : JSON.stringify(body));
	return { exitCode, stdout: "", stderr: "" };
}

interface StrykerCall {
	cmd: string[];
	opts?: SpawnOpts;
}

/** Real git inside `fixture`; Stryker calls are recorded, never executed. */
function fakeDeps(
	fixture: string,
	configs: StrykerConfig[],
	onStryker: (cmd: string[]) => SpawnResult,
	clock: number[] = [1000, 7500],
	reportsDir: string = mkdtempSync(join(root, "reports-")),
): { deps: DeltaDeps; stryker: StrykerCall[] } {
	const stryker: StrykerCall[] = [];
	let tick = 0;
	return {
		stryker,
		deps: {
			spawn: (cmd, opts) => {
				if (cmd[0] === "git") {
					const r = Bun.spawnSync(cmd, {
						cwd: fixture,
						stdin: "ignore",
						stdout: "pipe",
						stderr: "pipe",
						windowsHide: true,
					});
					return {
						exitCode: r.exitCode,
						stdout: r.stdout.toString(),
						stderr: r.stderr.toString(),
					};
				}
				stryker.push({ cmd, opts });
				return onStryker(cmd);
			},
			loadConfigs: async () => configs,
			now: () => clock[Math.min(tick++, clock.length - 1)] ?? 0,
			reportsDir,
		},
	};
}

/** Runs main with stdout/stderr captured; tests in a file run sequentially. */
async function captured(
	run: () => Promise<number>,
): Promise<{ code: number; out: string[]; err: string[] }> {
	const out: string[] = [];
	const err: string[] = [];
	const log = console.log;
	const error = console.error;
	console.log = (...a: unknown[]) => out.push(a.map(String).join(" "));
	console.error = (...a: unknown[]) => err.push(a.map(String).join(" "));
	try {
		const code = await run();
		return { code, out, err };
	} finally {
		console.log = log;
		console.error = error;
	}
}

const repoRoot = resolve(import.meta.dir, "..");

describe("addedRanges", () => {
	test("parses the exact ranges of a real base..head diff", () => {
		const diff = must(
			codeRepo.dir,
			"diff",
			"-U0",
			"--no-renames",
			`${codeRepo.base}..${codeRepo.head}`,
		);
		expect(addedRanges(diff)).toEqual([
			{ file: "src/foo.test.ts", start: 1, end: 1 },
			{ file: "src/foo.ts", start: 3, end: 5 },
			{ file: "src/new.ts", start: 1, end: 2 },
		]);
	});

	test("parses hunk edge cases", () => {
		// Multiple hunks in one file, one with an omitted count.
		expect(
			addedRanges(
				[
					"diff --git a/src/a.ts b/src/a.ts",
					"index 1111111..2222222 100644",
					"--- a/src/a.ts",
					"+++ b/src/a.ts",
					"@@ -1 +1,2 @@",
					"const a = 1;",
					"const b = 2;",
					"@@ -9,2 +10,3 @@",
					"x",
					"y",
					"z",
				].join("\n"),
			),
		).toEqual([
			{ file: "src/a.ts", start: 1, end: 2 },
			{ file: "src/a.ts", start: 10, end: 12 },
		]);
		// A deletion-only hunk adds nothing.
		expect(
			addedRanges(
				[
					"diff --git a/src/d.ts b/src/d.ts",
					"--- a/src/d.ts",
					"+++ b/src/d.ts",
					"@@ -5,3 +4,0 @@",
					"-old1",
					"-old2",
					"-old3",
				].join("\n"),
			),
		).toEqual([]);
		// A new file starts at line 1; /dev/null hides a deleted file.
		expect(
			addedRanges(
				[
					"diff --git a/src/new.ts b/src/new.ts",
					"new file mode 100644",
					"index 0000000..3333333",
					"--- /dev/null",
					"+++ b/src/new.ts",
					"@@ -0,0 +1,3 @@",
					"+const a = 1;",
					"+const b = 2;",
					"+const c = 3;",
				].join("\n"),
			),
		).toEqual([{ file: "src/new.ts", start: 1, end: 3 }]);
		// Binary markers never yield ranges.
		expect(
			addedRanges(
				[
					"diff --git a/img.png b/img.png",
					"index 1111111..2222222 100644",
					"Binary files a/img.png and b/img.png differ",
					"diff --git a/other.bin b/other.bin",
					"GIT binary patch",
				].join("\n"),
			),
		).toEqual([]);
		// git C-quotes names with spaces; the quotes are output, not the path.
		expect(
			addedRanges(
				[
					'diff --git "a/src/a b.ts" "b/src/a b.ts"',
					'--- "a/src/a b.ts"',
					'+++ "b/src/a b.ts"',
					"@@ -1 +1,2 @@",
					"x",
				].join("\n"),
			),
		).toEqual([{ file: "src/a b.ts", start: 1, end: 2 }]);
		// A hunk's added line reading "+++ b/evil.ts" is content, not a header.
		expect(
			addedRanges(
				[
					"diff --git a/src/a.ts b/src/a.ts",
					"--- a/src/a.ts",
					"+++ b/src/a.ts",
					"@@ -1 +1,2 @@",
					"const a = 1;",
					"+++ b/evil.ts",
					"@@ -9,1 +9,2 @@",
					"const b = 2;",
				].join("\n"),
			),
		).toEqual([
			{ file: "src/a.ts", start: 1, end: 2 },
			{ file: "src/a.ts", start: 9, end: 10 },
		]);
	});

	test("keeps ranges well formed on arbitrary diff text", async () => {
		const line = fc.oneof(
			fc.constant("diff --git a/src/a.ts b/src/a.ts"),
			fc.constant("index 1111111..2222222 100644"),
			fc.constant("--- a/src/a.ts"),
			fc.constant("+++ b/src/a.ts"),
			fc.constant("+++ /dev/null"),
			fc.constant("Binary files a/bin and b/bin differ"),
			fc.constant("@@ -3,2 +3,3 @@"),
			fc.constant("@@ -5 +5 @@"),
			fc.string({ maxLength: 30 }).map((s) => ` ${s}`),
			fc.string({ maxLength: 30 }).map((s) => `+${s}`),
			fc.string({ maxLength: 30 }).map((s) => `-${s}`),
		);
		await fc.assert(
			fc.property(fc.array(line, { maxLength: 80 }), (lines) => {
				for (const r of addedRanges(lines.join("\n"))) {
					expect(r.start).toBeGreaterThanOrEqual(1);
					expect(r.end).toBeGreaterThanOrEqual(r.start);
				}
			}),
		);
	});
});

describe("cacheBreaker", () => {
	test("names the inputs the differ cannot see", () => {
		for (const path of [
			"bun.lock",
			"package.json",
			"bunfig.toml",
			"tsconfig.json",
			"stryker.config.mjs",
			"stryker.turn.config.mjs",
			"scripts/stryker-base.mjs",
			"scripts/stryker-load.mjs",
			"scripts/stryker-cache-guard.mjs",
			"src/fixtures/trending/all.html",
			"src/fixtures/eval-bridge-stream.jsonl",
			"test/__fixtures__/a.json",
		])
			expect(cacheBreaker(["src/foo.ts", path])).toBe(path);
		for (const path of [
			"src/foo.ts",
			"src/foo.test.ts",
			"docs/specs/mutation-delta.md",
			"src/bun.lock",
			"web/package.json",
			"scripts/stryker.turn.config.mjs",
			"stryker.config.mjs.bak",
			"scripts/stryker-areas.ts",
			"src/fixtures",
			"src/fixturesX/a.html",
			"scripts/readme-screenshot.fixture.ts",
		])
			expect(cacheBreaker([path])).toBeNull();
	});

	test("returns the first breaker of any path list", async () => {
		const quiet = fc
			.array(fc.stringMatching(/^[a-z]{1,8}$/), { minLength: 1, maxLength: 4 })
			.filter((segments) => !segments.includes("fixtures"))
			.map((segments) => `src/${segments.join("/")}.ts`);
		const breaker = fc.oneof(
			fc.constantFrom("bun.lock", "package.json", "scripts/stryker-load.mjs"),
			fc.stringMatching(/^[a-z]{1,8}$/).map((n) => `stryker.${n}.config.mjs`),
			fc
				.array(fc.stringMatching(/^[a-z]{1,8}$/), { maxLength: 3 })
				.map((dirs) => [...dirs, "fixtures", "x.json"].join("/")),
		);
		await fc.assert(
			fc.property(
				fc.array(quiet, { maxLength: 6 }),
				fc.array(fc.oneof(quiet, breaker), { maxLength: 6 }),
				breaker,
				(before, after, first) => {
					expect(cacheBreaker(before)).toBeNull();
					expect(cacheBreaker([...before, first, ...after])).toBe(first);
				},
			),
		);
	});
});

describe("owns", () => {
	test("follows Stryker's last-match-wins semantics", () => {
		const mutate = ["src/**/*.ts", "!**/*.test.ts"];
		expect(owns(mutate, "src/foo.ts")).toBe(true);
		expect(owns(mutate, "src/foo.test.ts")).toBe(false);
		expect(owns(["src/turn.ts"], "src/turn.ts")).toBe(true);
		expect(owns(["src/turn.ts"], "src/store.ts")).toBe(false);
		expect(
			owns(["src/**", "!src/ui/**", "src/ui/app.ts"], "src/ui/app.ts"),
		).toBe(true);
		expect(owns(["src/ui/app.ts", "!src/ui/**"], "src/ui/app.ts")).toBe(false);
		expect(owns(["src/**"], "docs/note.md")).toBe(false);
	});
});

describe("configsFor", () => {
	test("maps one file to several configs and drops configs with no range", () => {
		const ranges: DeltaRange[] = [
			{ file: "src/foo.test.ts", start: 1, end: 1 },
			{ file: "src/foo.ts", start: 3, end: 5 },
			{ file: "src/new.ts", start: 1, end: 2 },
		];
		const groups = configsFor([wide, scope], ranges);
		expect(groups).toEqual([
			{
				config: wide,
				ranges: [
					{ file: "src/foo.ts", start: 3, end: 5 },
					{ file: "src/new.ts", start: 1, end: 2 },
				],
			},
		]);
		expect(
			groups.map((g) => g.ranges.map((r) => `${r.file}:${r.start}-${r.end}`)),
		).toEqual([["src/foo.ts:3-5", "src/new.ts:1-2"]]);
	});
});

describe("gateRuns", () => {
	const group = (name: string, ownTests: boolean, file: string) => ({
		config: { path: `/cfg/${name}.config.mjs`, name, mutate: [file], ownTests },
		ranges: [{ file, start: 1, end: 2 }],
	});
	const store = group("stryker.store", false, "src/store.ts");
	const turn = group("stryker.turn", true, "src/turn.ts");
	const ui = group("stryker.ui", false, "src/ui/time.ts");

	test("one run covers every config without test files of its own", () => {
		expect(gateRuns("/repo", [store, turn, ui])).toEqual([
			turn,
			{
				config: {
					path: join("/repo", "stryker.config.mjs"),
					name: "stryker.shared",
					mutate: [],
					ownTests: false,
				},
				ranges: [...store.ranges, ...ui.ranges],
			},
		]);
	});

	test("a single config keeps its own run and cache", () => {
		expect(gateRuns("/repo", [store, turn])).toEqual([store, turn]);
	});

	test("the real configs that share a run equal the base config", async () => {
		const options = async (path: string) => {
			const { default: config } = (await import(path)) as {
				default: Record<string, unknown>;
			};
			// What an area config may set: its files, cache, threshold and slots.
			const {
				mutate: _mutate,
				thresholds: _thresholds,
				incremental: _incremental,
				incrementalFile: _file,
				concurrency: _slots,
				...rest
			} = config;
			return rest;
		};
		const shared = (await loadConfigs(repoRoot)).filter((c) => !c.ownTests);
		expect(shared.length).toBeGreaterThan(1);
		const base = await options(join(repoRoot, "stryker.config.mjs"));
		for (const c of shared)
			expect({ name: c.name, ...(await options(c.path)) }).toEqual({
				name: c.name,
				...base,
			});
	});
});

describe("verdict", () => {
	test("counts tested mutants and picks survivors inside the ranges", () => {
		const ranges: DeltaRange[] = [
			{ file: "src/foo.ts", start: 3, end: 5 },
			{ file: "src/new.ts", start: 1, end: 2 },
		];
		const report: DeltaReport = {
			files: {
				"src/foo.ts": {
					mutants: [
						{
							status: "Survived",
							mutatorName: "StringLiteral",
							replacement: '"x"',
							location: { start: { line: 3 } },
						},
						{
							status: "Timeout",
							mutatorName: "MethodExpression",
							replacement: "suspended()",
							location: { start: { line: 4 } },
						},
						{
							status: "Survived",
							mutatorName: "StringLiteral",
							replacement: '"outside"',
							location: { start: { line: 1 } },
						},
						{
							status: "Killed",
							mutatorName: "StringLiteral",
							replacement: '"z"',
							location: { start: { line: 5 } },
						},
					],
				},
				"src/new.ts": {
					mutants: [
						{
							status: "NoCoverage",
							mutatorName: "Block",
							replacement: "{}",
							location: { start: { line: 2 } },
						},
					],
				},
				"src/untouched.ts": {
					mutants: [
						{
							status: "Survived",
							mutatorName: "Block",
							replacement: "{}",
							location: { start: { line: 3 } },
						},
					],
				},
			},
		};
		const v = verdict(report, ranges);
		expect(v.tested).toBe(4);
		expect(v.survivors).toEqual([
			{
				file: "src/foo.ts",
				line: 3,
				mutatorName: "StringLiteral",
				replacement: '"x"',
				status: "Survived",
			},
			{
				file: "src/new.ts",
				line: 2,
				mutatorName: "Block",
				replacement: "{}",
				status: "NoCoverage",
			},
		]);
	});

	test("counts an Ignored static mutant separately from tested mutants", () => {
		const ranges: DeltaRange[] = [{ file: "src/foo.ts", start: 3, end: 5 }];
		const report: DeltaReport = {
			files: {
				"src/foo.ts": {
					mutants: [
						{
							status: "Ignored",
							statusReason: 'Static mutant (and "ignoreStatic" was enabled)',
							mutatorName: "Block",
							replacement: "{}",
							location: { start: { line: 3 } },
						},
						{
							// An Ignored mutant without the static reason is still not a
							// verdict, but it is not the gate's static count either.
							status: "Ignored",
							statusReason: "some other skip",
							mutatorName: "Block",
							replacement: "{}",
							location: { start: { line: 4 } },
						},
						{
							status: "Killed",
							mutatorName: "StringLiteral",
							replacement: '"x"',
							location: { start: { line: 5 } },
						},
					],
				},
			},
		};
		const v = verdict(report, ranges);
		expect(v.tested).toBe(1);
		expect(v.ignoredStatic).toBe(1);
		expect(v.survivors).toEqual([]);
	});
});

describe("main", () => {
	test("runs the owning configs and fails on a planted survivor", async () => {
		let wrapperBody = "";
		const { deps, stryker } = fakeDeps(codeRepo.dir, [wide, scope], (cmd) => {
			wrapperBody = readFileSync(cmd[2] ?? "", "utf8");
			return writeReport(cmd, {
				files: {
					"src/foo.ts": {
						mutants: [
							{
								status: "Survived",
								mutatorName: "StringLiteral",
								replacement: '"changed"',
								location: { start: { line: 3 } },
							},
							{
								status: "Killed",
								mutatorName: "StringLiteral",
								replacement: '"other"',
								location: { start: { line: 4 } },
							},
						],
					},
					"src/new.ts": {
						mutants: [
							{
								status: "Killed",
								mutatorName: "Block",
								replacement: "{}",
								location: { start: { line: 1 } },
							},
						],
					},
				},
			});
		});
		const { code, out, err } = await captured(() =>
			main([codeRepo.base, codeRepo.head], deps),
		);
		expect(code).toBe(1);
		expect(out).toEqual([
			"mutation delta gate: FAILED (1 survivors)",
			'src/foo.ts:3 [StringLiteral] "changed" (Survived)',
		]);
		expect(err).toEqual([
			"mutation delta gate: 1 config(s) in 1 run(s), 7s",
			"mutation delta gate: static mutants ignored: 0 (not run)",
		]);
		// Only the owning config runs; the run goes through the generated wrapper
		// config, and Stryker's own exit code (1) is ignored.
		const wrapper = join(repoRoot, "ott-delta-stryker.fixturewide.config.mjs");
		expect(stryker).toEqual([
			{
				cmd: [
					join(repoRoot, "node_modules", ".bin", "stryker"),
					"run",
					wrapper,
					"--mutate",
					"src/foo.ts:3-5,src/new.ts:1-2",
				],
				opts: { cwd: repoRoot, stdio: "inherit" },
			},
		]);
		// The json reporter points at a per-run tmp file: the name carries the
		// config plus one UUID, so two gates never share a report file.
		const reportFile = reportFileOf(wrapperBody);
		expect(reportFile).toMatch(
			/ott-delta-stryker\.fixturewide-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/,
		);
		expect(wrapperBody).toBe(
			`import base from ${JSON.stringify(pathToFileURL(wide.path).href)};\n` +
				`export default { ...base, reporters: ["clear-text", "json", "progress"], ignoreStatic: true, jsonReporter: { fileName: ${JSON.stringify(reportFile)} } };\n`,
		);
		expect(existsSync(wrapper)).toBe(false);
	});

	test("starts Stryker one time for the shared configs and one time for a config with own tests", async () => {
		const config = (name: string, file: string, ownTests: boolean) => ({
			path: `/cfg/${name}.config.mjs`,
			name,
			mutate: [file],
			ownTests,
		});
		const bodies: string[] = [];
		const { deps, stryker } = fakeDeps(
			codeRepo.dir,
			[
				config("stryker.one", "src/foo.ts", false),
				config("stryker.own", "src/foo.ts", true),
				config("stryker.two", "src/new.ts", false),
			],
			(cmd) => {
				bodies.push(readFileSync(cmd[2] ?? "", "utf8"));
				return writeReport(cmd, {
					files: {
						"src/foo.ts": {
							mutants: [
								{
									status: bodies.length === 2 ? "Survived" : "Killed",
									mutatorName: "StringLiteral",
									replacement: '""',
									location: { start: { line: 3 } },
								},
							],
						},
					},
				});
			},
		);
		const { code, out, err } = await captured(() =>
			main([codeRepo.base, codeRepo.head], deps),
		);
		expect(stryker.map((s) => s.cmd[4])).toEqual([
			"src/foo.ts:3-5",
			"src/foo.ts:3-5,src/new.ts:1-2",
		]);
		// Only the shared run leaves the caches of the area configs alone.
		expect(bodies.map((b) => b.includes("incremental: false"))).toEqual([
			false,
			true,
		]);
		expect(code).toBe(1);
		expect(out[0]).toBe("mutation delta gate: FAILED (1 survivors)");
		expect(err[0]).toBe("mutation delta gate: 3 config(s) in 2 run(s), 7s");
	});

	test("counts Timeout inside a range as detected", async () => {
		const { deps, stryker } = fakeDeps(codeRepo.dir, [wide], (cmd) =>
			writeReport(cmd, {
				files: {
					"src/foo.ts": {
						mutants: [
							{
								status: "Timeout",
								mutatorName: "MethodExpression",
								replacement: "suspended()",
								location: { start: { line: 3 } },
							},
							{
								status: "Killed",
								mutatorName: "Block",
								replacement: "{}",
								location: { start: { line: 5 } },
							},
							{
								status: "Killed",
								mutatorName: "Block",
								replacement: "{}",
								location: { start: { line: 1 } },
							},
						],
					},
				},
			}),
		);
		const { code, out } = await captured(() =>
			main([codeRepo.base, codeRepo.head], deps),
		);
		expect(code).toBe(0);
		expect(out).toEqual([
			"mutation delta gate: passed (2 mutants tested in changed lines, 0 survivors)",
		]);
		expect(stryker).toHaveLength(1);
	});

	test("an ignored static mutant is no survivor and the run reports its count", async () => {
		const { deps } = fakeDeps(codeRepo.dir, [wide], (cmd) =>
			writeReport(cmd, {
				files: {
					"src/foo.ts": {
						mutants: [
							{
								status: "Ignored",
								statusReason: 'Static mutant (and "ignoreStatic" was enabled)',
								mutatorName: "Block",
								replacement: "{}",
								location: { start: { line: 3 } },
							},
							{
								status: "Killed",
								mutatorName: "StringLiteral",
								replacement: '"other"',
								location: { start: { line: 3 } },
							},
						],
					},
				},
			}),
		);
		const { code, out, err } = await captured(() =>
			main([codeRepo.base, codeRepo.head], deps),
		);
		expect(code).toBe(0);
		expect(out).toEqual([
			"mutation delta gate: passed (1 mutants tested in changed lines, 0 survivors)",
		]);
		expect(err).toEqual([
			"mutation delta gate: 1 config(s) in 1 run(s), 7s",
			"mutation delta gate: static mutants ignored: 1 (not run)",
		]);
	});

	test("ignores a Survived mutant outside all ranges", async () => {
		const { deps } = fakeDeps(codeRepo.dir, [wide], (cmd) =>
			writeReport(cmd, {
				files: {
					"src/foo.ts": {
						mutants: [
							{
								status: "Survived",
								mutatorName: "StringLiteral",
								replacement: '"before"',
								location: { start: { line: 1 } },
							},
							{
								status: "Killed",
								mutatorName: "StringLiteral",
								replacement: '"other"',
								location: { start: { line: 3 } },
							},
						],
					},
				},
			}),
		);
		const { code, out } = await captured(() =>
			main([codeRepo.base, codeRepo.head], deps),
		);
		expect(code).toBe(0);
		expect(out).toEqual([
			"mutation delta gate: passed (1 mutants tested in changed lines, 0 survivors)",
		]);
	});

	test("a range with only source edits runs with the caches", async () => {
		const reports = seededReports();
		const seen: boolean[] = [];
		const { deps, stryker } = fakeDeps(
			codeRepo.dir,
			[wide],
			(cmd) => {
				seen.push(...CACHES.map((n) => existsSync(join(reports, n))));
				return writeReport(cmd, { files: {} });
			},
			undefined,
			reports,
		);
		const { code, err } = await captured(() =>
			main([codeRepo.base, codeRepo.head], deps),
		);
		expect(code).toBe(0);
		expect(seen).toEqual([true, true]);
		expect(stryker[0]?.cmd).not.toContain("--force");
		expect(err).toEqual([
			"mutation delta gate: 1 config(s) in 1 run(s), 7s",
			"mutation delta gate: static mutants ignored: 0 (not run)",
		]);
		for (const name of [...CACHES, "mutation.json"])
			expect(existsSync(join(reports, name))).toBe(true);
	});

	test.each([
		"bun.lock",
		"package.json",
		"stryker.fixturewide.config.mjs",
		"scripts/stryker-base.mjs",
		"src/fixtures/trending/all.html",
	])("a range that touches %s deletes the caches first", async (extra) => {
		const fixture = codeRepoWith(extra);
		const reports = seededReports();
		const seen: boolean[] = [];
		const { deps, stryker } = fakeDeps(
			fixture.dir,
			[wide],
			(cmd) => {
				seen.push(...CACHES.map((n) => existsSync(join(reports, n))));
				return writeReport(cmd, { files: {} });
			},
			undefined,
			reports,
		);
		const { code, err } = await captured(() =>
			main([fixture.base, fixture.head], deps),
		);
		expect(code).toBe(0);
		expect(stryker).toHaveLength(1);
		expect(seen).toEqual([false, false]);
		expect(err[0]).toBe(
			`mutation delta gate: ${extra} changed, removed 2 incremental cache file(s)`,
		);
		expect(existsSync(join(reports, "mutation.json"))).toBe(true);
	});

	test("a deleted lockfile also deletes the caches", async () => {
		const fixture = repo((dir) => {
			codeHead(dir);
			writeFileSync(join(dir, "bun.lock"), "lock\n");
		});
		must(fixture.dir, "rm", "-q", "bun.lock");
		writeFileSync(join(fixture.dir, "src", "new.ts"), "export const c = 3;\n");
		must(fixture.dir, "add", "src/new.ts");
		must(fixture.dir, "commit", "-q", "-m", "drop lock");
		const head = must(fixture.dir, "rev-parse", "HEAD");
		const reports = seededReports();
		const { deps } = fakeDeps(
			fixture.dir,
			[wide],
			(cmd) => writeReport(cmd, { files: {} }),
			undefined,
			reports,
		);
		// The range holds only the delete: --no-renames still lists the removed path.
		const { code, err } = await captured(() =>
			main([fixture.head, head], deps),
		);
		expect(code).toBe(0);
		expect(err[0]).toBe(
			"mutation delta gate: bun.lock changed, removed 2 incremental cache file(s)",
		);
		for (const name of CACHES)
			expect(existsSync(join(reports, name))).toBe(false);
	});

	test("a breaker without owned ranges deletes nothing", async () => {
		const fixture = repo((dir) => writeFileSync(join(dir, "bun.lock"), "x\n"));
		const reports = seededReports();
		const { deps, stryker } = fakeDeps(
			fixture.dir,
			[wide],
			() => {
				throw new Error("must not run Stryker");
			},
			undefined,
			reports,
		);
		const { code } = await captured(() =>
			main([fixture.base, fixture.head], deps),
		);
		expect(code).toBe(0);
		expect(stryker).toHaveLength(0);
		for (const name of CACHES)
			expect(existsSync(join(reports, name))).toBe(true);
	});

	test("a breaker with no reports dir removes nothing and runs", async () => {
		const fixture = codeRepoWith("bun.lock");
		const { deps, stryker } = fakeDeps(
			fixture.dir,
			[wide],
			(cmd) => writeReport(cmd, { files: {} }),
			undefined,
			join(root, "no-reports-dir"),
		);
		const { code, err } = await captured(() =>
			main([fixture.base, fixture.head], deps),
		);
		expect(code).toBe(0);
		expect(stryker).toHaveLength(1);
		expect(err[0]).toBe(
			"mutation delta gate: bun.lock changed, removed 0 incremental cache file(s)",
		);
	});

	test("exits 2 before Stryker when the caches cannot be removed", async () => {
		const fixture = codeRepoWith("bun.lock");
		const notADir = join(root, "reports-file");
		writeFileSync(notADir, "");
		const { deps, stryker } = fakeDeps(
			fixture.dir,
			[wide],
			() => {
				throw new Error("must not run Stryker");
			},
			undefined,
			notADir,
		);
		const { code, err } = await captured(() =>
			main([fixture.base, fixture.head], deps),
		);
		expect(code).toBe(2);
		expect(err[0]).toContain(
			"mutation delta gate: cannot remove incremental caches:",
		);
		expect(stryker).toHaveLength(0);
	});

	test("runs nothing for docs and test files only", async () => {
		const { deps, stryker } = fakeDeps(docsOnly.dir, [wide, scope], () => {
			throw new Error("must not run Stryker");
		});
		const { code, out } = await captured(() =>
			main([docsOnly.base, docsOnly.head], deps),
		);
		expect(code).toBe(0);
		expect(out).toEqual([
			"no ranges: no changed file is mutated by a Stryker config",
		]);
		expect(stryker).toHaveLength(0);
	});

	test("exits 2 when a report is missing", async () => {
		let reportFile = "";
		const absent: StrykerConfig = { ...wide, name: "stryker.absent" };
		const { deps, stryker } = fakeDeps(codeRepo.dir, [absent], (cmd) => {
			reportFile = reportFileOf(readFileSync(cmd[2] ?? "", "utf8"));
			return { exitCode: 0, stdout: "", stderr: "" };
		});
		const { code, err } = await captured(() =>
			main([codeRepo.base, codeRepo.head], deps),
		);
		expect(code).toBe(2);
		expect(err[0]).toContain(`Stryker left no report at ${reportFile}`);
		expect(stryker).toHaveLength(1);
	});

	test("exits 2 when a report is unparseable", async () => {
		let reportFile = "";
		const { deps } = fakeDeps(codeRepo.dir, [wide], (cmd) => {
			reportFile = reportFileOf(readFileSync(cmd[2] ?? "", "utf8"));
			return writeReport(cmd, "not json");
		});
		const { code, err } = await captured(() =>
			main([codeRepo.base, codeRepo.head], deps),
		);
		expect(code).toBe(2);
		expect(err[0]).toContain(`cannot parse report ${reportFile}`);
	});

	test("two runs in one process name distinct report files", async () => {
		// Two concurrent gates on one machine used to share one fixed /tmp path
		// and could read another card's report; each run must name its own file.
		const paths: string[] = [];
		const { deps } = fakeDeps(codeRepo.dir, [wide], (cmd) => {
			paths.push(reportFileOf(readFileSync(cmd[2] ?? "", "utf8")));
			return writeReport(cmd, { files: {} });
		});
		const first = await captured(() =>
			main([codeRepo.base, codeRepo.head], deps),
		);
		const second = await captured(() =>
			main([codeRepo.base, codeRepo.head], deps),
		);
		expect(first.code).toBe(0);
		expect(second.code).toBe(0);
		expect(paths).toHaveLength(2);
		expect(paths[0]).not.toBe(paths[1]);
	});

	test("exits 2 when the config loader fails", async () => {
		const { deps, stryker } = fakeDeps(codeRepo.dir, [], () => ({
			exitCode: 0,
			stdout: "",
			stderr: "",
		}));
		const failing: DeltaDeps = {
			...deps,
			loadConfigs: async () => {
				throw new Error("bad config");
			},
		};
		const { code, err } = await captured(() =>
			main([codeRepo.base, codeRepo.head], failing),
		);
		expect(code).toBe(2);
		expect(err[0]).toContain("cannot load Stryker configs: bad config");
		expect(stryker).toHaveLength(0);
	});

	test("exits 2 on an unknown base and on bad usage", async () => {
		const { deps, stryker } = fakeDeps(codeRepo.dir, [wide], () => ({
			exitCode: 0,
			stdout: "",
			stderr: "",
		}));
		const failed = await captured(() => main(["nosuchref"], deps));
		expect(failed.code).toBe(2);
		expect(failed.err[0]).toContain("git merge-base nosuchref HEAD failed:");
		expect(stryker).toHaveLength(0);

		const never: DeltaDeps = {
			spawn: () => {
				throw new Error("must not spawn");
			},
			loadConfigs: async () => {
				throw new Error("must not load");
			},
			now: () => 0,
			reportsDir: seededReports(),
		};
		expect(await captured(() => main([], never))).toMatchObject({ code: 2 });
		expect(await captured(() => main(["a", "b", "c"], never))).toMatchObject({
			code: 2,
		});
	});
});

describe("loadConfigs", () => {
	test("reads mutate arrays from the stryker*.config.mjs files at a root", async () => {
		const dir = join(root, "configs");
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "stryker.main.config.mjs"),
			"export default { mutate: ['src/**/*.ts', '!**/*.test.ts'] };\n",
		);
		writeFileSync(
			join(dir, "stryker.turn.config.mjs"),
			"export default { mutate: ['src/turn.ts'], bun: { testFiles: ['src/turn.test.ts'] } };\n",
		);
		// No stryker prefix: not a config, ignored.
		writeFileSync(join(dir, "other.config.mjs"), "export default {};\n");
		expect(await loadConfigs(dir)).toEqual([
			{
				path: join(dir, "stryker.main.config.mjs"),
				name: "stryker.main",
				mutate: ["src/**/*.ts", "!**/*.test.ts"],
				ownTests: false,
			},
			{
				path: join(dir, "stryker.turn.config.mjs"),
				name: "stryker.turn",
				mutate: ["src/turn.ts"],
				ownTests: true,
			},
		]);
	});

	test("rejects a config without a mutate array", async () => {
		const dir = join(root, "configs-bad");
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "stryker.empty.config.mjs"),
			"export default { testRunner: 'command' };\n",
		);
		await expect(loadConfigs(dir)).rejects.toThrow(
			"stryker.empty.config.mjs: default export has no mutate array",
		);
	});

	// OTTR-1275: the base config keeps the full mutate set as the reference universe,
	// so a file like src/store.ts matches both stryker.config.mjs and
	// stryker.store.config.mjs. Discovering the base config made the delta gate run
	// every changed file's mutants twice.
	test("skips the base stryker.config.mjs the area configs superseded", async () => {
		const dir = join(root, "configs-base");
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "stryker.config.mjs"),
			"export default { mutate: ['src/**/*.ts', '!**/*.test.ts'] };\n",
		);
		writeFileSync(
			join(dir, "stryker.store.config.mjs"),
			"export default { mutate: ['src/store*.ts'] };\n",
		);
		expect(await loadConfigs(dir)).toEqual([
			{
				path: join(dir, "stryker.store.config.mjs"),
				name: "stryker.store",
				mutate: ["src/store*.ts"],
				ownTests: false,
			},
		]);
	});

	// The delta gate's own deadlock regression (OTTR-366): the real configs took the mutation
	// lock at import time, so loadConfigs here made this test process hold the lock its
	// Stryker children then waited for. Reading the configs must leave the lock alone; only a
	// Stryker run takes it (stryker-load.mjs isStrykerRun, gated in scripts/stryker-base.mjs).
	test("reading the real configs takes no mutation lock", async () => {
		const configs = await loadConfigs(resolve(import.meta.dir, ".."));
		expect(configs.length).toBeGreaterThan(0);
		// OTTR-1275: the base config is the reference universe, not a run config —
		// every file it owns is owned by exactly one area config, so discovering it
		// would make the delta gate repeat mutation work for every changed file.
		expect(configs.some((c) => c.name === "stryker")).toBe(false);
		for (const file of ["src/store.ts", "src/ui/models.ts", "src/types.ts"]) {
			const owners = configs.filter((c) => owns(c.mutate, file));
			expect(owners.map((c) => c.name)).toHaveLength(1);
		}
		const lock = join(tmpdir(), "ott-stryker.lock");
		let holder: unknown;
		try {
			holder = JSON.parse(readFileSync(lock, "utf8")).pid;
		} catch {
			// No lock file: nothing holds it, which is the pass.
		}
		expect(holder).not.toBe(process.pid);
	});
});

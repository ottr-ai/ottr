#!/usr/bin/env bun
// Delta mutation gate: runs Stryker only over the lines a commit range adds.
// Usage: bun run test:mutation:delta <base> [head] (docs/specs/mutation-delta.md, section 1).
// Exit 0 pass or no owned ranges; 1 a mutant survived or has no coverage on a changed
// line; 2 environment failure (bad args, git, config load, Stryker without a report).
// Stryker's own exit code is ignored when its report exists: a threshold break must not
// mask the gate's verdict.
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { ENV_ROOT_FILES, GUARD_MODULES } from "./stryker-cache-guard.mjs";

/** One added-line hunk in the head tree; `end` is inclusive, Stryker range style. */
export interface DeltaRange {
	file: string;
	start: number;
	end: number;
}

/** A Stryker config at the repo root, read from its default export. */
export interface StrykerConfig {
	path: string;
	/** Base file name without .config.mjs, e.g. "stryker.release". */
	name: string;
	mutate: string[];
	/** True when the config names test files of its own, so its options fit only those. */
	ownTests: boolean;
}

/** One mutant in the JSON report; only the fields the gate reads. */
export interface ReportMutant {
	status?: string;
	statusReason?: string;
	mutatorName?: string;
	replacement?: string;
	location?: { start?: { line?: number } };
}

/** The mutation-testing-elements report one Stryker run leaves. */
export interface DeltaReport {
	files?: Record<string, { mutants?: ReportMutant[] }>;
}

/** A mutant the gate fails on: on a changed line and Survived or NoCoverage. */
export interface Survivor {
	file: string;
	line: number;
	mutatorName: string;
	replacement: string;
	status: string;
}

export interface SpawnOpts {
	cwd?: string;
	stdio?: "pipe" | "inherit";
}

export interface SpawnResult {
	exitCode: number | null;
	stdout: string;
	stderr: string;
}

export interface DeltaDeps {
	spawn: (cmd: string[], opts?: SpawnOpts) => SpawnResult;
	loadConfigs: (repoRoot: string) => Promise<StrykerConfig[]>;
	now: () => number;
	/** The folder of the configs' incremental caches (`reports/` at the repo root). */
	reportsDir: string;
}

export type ExitCode = 0 | 1 | 2;

const HUNK = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/;

/** The repo path of a `+++ ` header, null for /dev/null (a deleted file). */
function addedPath(line: string): string | null {
	let name = line.slice(4).replace(/\r$/, "");
	// git C-quotes names with spaces or special chars; the quotes are output.
	if (name.startsWith('"') && name.endsWith('"'))
		name = name.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
	if (name === "/dev/null") return null;
	return name.startsWith("b/") ? name.slice(2) : name;
}

/** Turns `git diff -U0 --no-renames` output into one range per added hunk. */
export function addedRanges(diff: string): DeltaRange[] {
	const ranges: DeltaRange[] = [];
	let file: string | null = null;
	let inHunk = false;
	for (const line of diff.split("\n")) {
		if (line.startsWith("diff --git ")) {
			file = null;
			inHunk = false;
			continue;
		}
		const hunk = HUNK.exec(line);
		if (hunk !== null) {
			inHunk = true;
			const start = Number(hunk[1]);
			// count 0: a deletion-only hunk adds nothing to mutate.
			const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
			if (file !== null && count > 0)
				ranges.push({ file, start, end: start + count - 1 });
			continue;
		}
		// File headers only outside hunks: a hunk's added line can read "+++ b/x" itself.
		if (!inHunk && line.startsWith("+++ ")) file = addedPath(line);
	}
	return ranges;
}

/** Stryker ownership: ordered match, `!` excludes, the last matching pattern wins. */
export function owns(mutate: string[], file: string): boolean {
	let owned: boolean | null = null;
	for (const pattern of mutate) {
		const exclude = pattern.startsWith("!");
		if (new Bun.Glob(exclude ? pattern.slice(1) : pattern).match(file))
			owned = !exclude;
	}
	return owned === true;
}

/** One Stryker run: its config and the changed ranges it mutates. */
interface DeltaRun {
	config: StrykerConfig;
	ranges: DeltaRange[];
}

/** The ranges each config runs; one changed file may feed several configs. */
export function configsFor(
	configs: StrykerConfig[],
	ranges: DeltaRange[],
): DeltaRun[] {
	const perFile = new Map<string, DeltaRange[]>();
	for (const r of ranges) {
		const list = perFile.get(r.file) ?? [];
		list.push(r);
		perFile.set(r.file, list);
	}
	const groups: { config: StrykerConfig; ranges: DeltaRange[] }[] = [];
	for (const config of configs) {
		const owned: DeltaRange[] = [];
		for (const [file, rs] of perFile)
			if (owns(config.mutate, file)) owned.push(...rs);
		if (owned.length > 0) groups.push({ config, ranges: owned });
	}
	return groups;
}

const SHARED_RUN = "stryker.shared";

/**
 * The runs of a gate. Each run starts with a dry run of its tests, and for the whole suite
 * that took 25 minutes (2026-12-24). A config with test files of its own runs alone. Every
 * other config equals the base config except for its files, cache, threshold and concurrency
 * (mutation-delta.test.ts holds the real configs to that), so one run covers them all.
 */
export function gateRuns(repoRoot: string, groups: DeltaRun[]): DeltaRun[] {
	const shared = groups.filter((g) => !g.config.ownTests);
	if (shared.length < 2) return groups;
	return [
		...groups.filter((g) => g.config.ownTests),
		{
			config: {
				path: join(repoRoot, "stryker.config.mjs"),
				name: SHARED_RUN,
				mutate: [],
				ownTests: false,
			},
			ranges: shared.flatMap((g) => g.ranges),
		},
	];
}

/** The mutant line, or null when the report has no usable location. */
function mutantLine(m: ReportMutant): number | null {
	const line = m.location?.start?.line;
	return typeof line === "number" ? line : null;
}

/** Whether the line falls inside one of the added hunks of this file. */
function onChangedLine(
	file: string,
	line: number,
	ranges: DeltaRange[],
): boolean {
	return ranges.some(
		(r) => r.file === file && line >= r.start && line <= r.end,
	);
}

/** The mutant as a survivor, or null when its status passes the gate. */
function survivorOf(
	m: ReportMutant,
	file: string,
	line: number,
): Survivor | null {
	if (m.status !== "Survived" && m.status !== "NoCoverage") return null;
	return {
		file,
		line,
		mutatorName: m.mutatorName ?? "unknown",
		replacement: m.replacement ?? "unknown",
		status: m.status,
	};
}

/** The report verdict: `tested` mutants on changed lines, `survivors` the failing ones,
 * `ignoredStatic` the static mutants the run skipped (ignoreStatic). */
export function verdict(
	report: DeltaReport,
	ranges: DeltaRange[],
): { tested: number; survivors: Survivor[]; ignoredStatic: number } {
	let tested = 0;
	let ignoredStatic = 0;
	const survivors: Survivor[] = [];
	for (const [file, fileResult] of Object.entries(report.files ?? {})) {
		for (const m of fileResult.mutants ?? []) {
			const line = mutantLine(m);
			if (line === null || !onChangedLine(file, line, ranges)) continue;
			if (m.status === "Ignored") {
				// The wrapper sets ignoreStatic: Stryker marks a static mutant Ignored
				// without running it (mutant-test-planner.js, "Static mutant and
				// ignoreStatic"). A skipped mutant is not a verdict, so it counts
				// neither as tested nor as a survivor.
				if ((m.statusReason ?? "").includes("Static mutant")) ignoredStatic++;
				continue;
			}
			tested++;
			const s = survivorOf(m, file, line);
			if (s !== null) survivors.push(s);
		}
	}
	return { tested, survivors, ignoredStatic };
}

/**
 * Reads every run config at the repo root — the ten area configs and the four module
 * configs. The base config `stryker.config.mjs` is skipped: it holds the full mutate
 * set as the reference universe (scripts/stryker-areas.ts checks the partition against
 * it), so every file it owns is also owned by an area config, and discovering it made
 * the delta gate run each changed file's mutants twice (OTTR-1275). Throws when a run
 * config has no mutate array.
 */
export async function loadConfigs(repoRoot: string): Promise<StrykerConfig[]> {
	const names = readdirSync(repoRoot)
		.filter((f) => /^stryker.*\.config\.mjs$/.test(f))
		.filter((f) => f !== "stryker.config.mjs")
		.sort();
	const configs: StrykerConfig[] = [];
	for (const name of names) {
		const path = join(repoRoot, name);
		// Dynamic import: the config files exist only after readdirSync, so a static
		// import cannot name them at author time (runtime registry exception).
		const mod = (await import(path)) as {
			default?: { mutate?: unknown; bun?: { testFiles?: unknown } };
		};
		const mutate = mod.default?.mutate;
		if (!Array.isArray(mutate))
			throw new Error(`${name}: default export has no mutate array`);
		configs.push({
			path,
			name: name.replace(/\.config\.mjs$/, ""),
			mutate: mutate.map(String),
			ownTests: mod.default?.bun?.testFiles !== undefined,
		});
	}
	return configs;
}

function realSpawn(cmd: string[], opts?: SpawnOpts): SpawnResult {
	// Literal stdio options keep Bun's SyncSubprocess typed per branch.
	if (opts?.stdio === "inherit") {
		const r = Bun.spawnSync(cmd, {
			cwd: opts.cwd,
			stdin: "ignore",
			stdout: "inherit",
			stderr: "inherit",
			windowsHide: true,
		});
		return { exitCode: r.exitCode, stdout: "", stderr: "" };
	}
	const r = Bun.spawnSync(cmd, {
		cwd: opts?.cwd,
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

const REPO_ROOT = resolve(import.meta.dir, "..");

const realDeps: DeltaDeps = {
	spawn: realSpawn,
	loadConfigs,
	now: () => Date.now(),
	reportsDir: join(REPO_ROOT, "reports"),
};

const CACHE_FILE = /^stryker-incremental.*\.json$/;

/**
 * The first changed path that can change a verdict without a source or test diff, or
 * null: the guard's environment root files, a root Stryker config, a shared Stryker
 * module, or a test fixture (docs/specs/mutation-delta.md, "Cache invalidation").
 */
export function cacheBreaker(paths: string[]): string | null {
	const modules = new Set(GUARD_MODULES.map((name) => `scripts/${name}`));
	return (
		paths.find((path) => {
			const segments = path.split("/");
			return (
				ENV_ROOT_FILES.includes(path) ||
				/^stryker[^/]*\.config\.mjs$/.test(path) ||
				modules.has(path) ||
				segments
					.slice(0, -1)
					.some((dir) => dir === "fixtures" || dir === "__fixtures__")
			);
		}) ?? null
	);
}

/** Deletes every incremental cache and guard sidecar in `dir`; a missing dir holds none. */
function clearCaches(dir: string): number {
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return 0;
		throw e;
	}
	const caches = names.filter((name) => CACHE_FILE.test(name));
	for (const name of caches) rmSync(join(dir, name), { force: true });
	return caches.length;
}

/** A wrapper config next to the real one, removed again after the run: the JSON report
 * path has no CLI form (commander registers no --jsonReporter flags), so each run extends
 * the real config with the json reporter and an absolute report path.
 *
 * `progress` stays in the reporter list: the spread would otherwise replace the base
 * reporters and leave the board without progress lines for the whole run (the global
 * mutation rule requires progress in every reporter list).
 *
 * `ignoreStatic: true` bounds the run: a static mutant runs the whole dry-run suite once
 * per mutant (measured 275 static mutants in the git config alone on 2026-12-23, about
 * 8 minutes each at 2 slots — roughly 18 hours for one config), so a release range that
 * changes bun.lock could never finish the gate. The gate reports the ignored static
 * count on stderr; the Review button's full run still tests static mutants.
 *
 * The shared run uses no incremental cache: each cache belongs to one area config. */
function writeWrapperConfig(
	repoRoot: string,
	config: StrykerConfig,
	reportPath: string,
): string {
	const wrapper = join(repoRoot, `ott-delta-${config.name}.config.mjs`);
	writeFileSync(
		wrapper,
		`import base from ${JSON.stringify(pathToFileURL(config.path).href)};\n` +
			`export default { ...base, reporters: ["clear-text", "json", "progress"], ignoreStatic: true, ${config.name === SHARED_RUN ? "incremental: false, " : ""}jsonReporter: { fileName: ${JSON.stringify(reportPath)} } };\n`,
	);
	return wrapper;
}

/** The report of one run, or why the gate cannot read it. */
function readReport(path: string): { report: DeltaReport } | { error: string } {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch {
		return { error: `Stryker left no report at ${path}` };
	}
	try {
		return { report: JSON.parse(text) as DeltaReport };
	} catch (e) {
		return {
			error: `cannot parse report ${path}: ${e instanceof Error ? e.message : String(e)}`,
		};
	}
}

/** Parsed CLI args, or null when the invocation is wrong. */
function parseArgs(argv: string[]): { base: string; head: string } | null {
	if (argv.length < 1 || argv.length > 2) return null;
	return { base: argv[0] ?? "", head: argv[1] ?? "HEAD" };
}

/** The commit range to diff, or why the git plumbing failed. */
function gitRanges(
	repoRoot: string,
	base: string,
	head: string,
	deps: DeltaDeps,
): { diff: string; paths: string[] } | { error: string } {
	const merged = deps.spawn(["git", "merge-base", base, head], {
		cwd: repoRoot,
	});
	if (merged.exitCode !== 0)
		return {
			error: `git merge-base ${base} ${head} failed: ${merged.stderr.trim()}`,
		};
	const range = `${merged.stdout.trim()}..${head}`;
	const diff = deps.spawn(["git", "diff", "-U0", "--no-renames", range], {
		cwd: repoRoot,
	});
	if (diff.exitCode !== 0)
		return { error: `git diff ${range} failed: ${diff.stderr.trim()}` };
	const names = deps.spawn(
		["git", "diff", "--name-only", "-z", "--no-renames", range],
		{ cwd: repoRoot },
	);
	if (names.exitCode !== 0)
		return {
			error: `git diff --name-only ${range} failed: ${names.stderr.trim()}`,
		};
	return {
		diff: diff.stdout,
		paths: names.stdout.split("\0").filter((p) => p !== ""),
	};
}

/** The repo's Stryker configs, or why the gate cannot load them. */
async function safeLoadConfigs(
	repoRoot: string,
	deps: DeltaDeps,
): Promise<StrykerConfig[] | { error: string }> {
	try {
		return await deps.loadConfigs(repoRoot);
	} catch (e) {
		return {
			error: `cannot load Stryker configs: ${e instanceof Error ? e.message : String(e)}`,
		};
	}
}

/** One Stryker run over the owned ranges: its verdict, or why the gate cannot read it. */
function runConfig(
	repoRoot: string,
	config: StrykerConfig,
	ranges: DeltaRange[],
	deps: DeltaDeps,
):
	| { tested: number; survivors: Survivor[]; ignoredStatic: number }
	| { error: string } {
	// tmpdir() is machine-global and the board runs several delta gates in
	// parallel worktrees: a fixed name let one gate read a report another
	// card's run had written in between (OTTR-479). One UUID per config run
	// keeps concurrent gates apart and lets the gate delete its own report.
	const reportPath = join(
		tmpdir(),
		`ott-delta-${config.name}-${randomUUID()}.json`,
	);
	// The CLI's --mutate is a comma list (stryker-cli.js): a repeated flag overwrites.
	// The JSON report path has no CLI form (commander registers no --jsonReporter
	// flags), so each run extends the real config with the json reporter through a
	// wrapper config next to it, removed again after the run. No --force: the run
	// reuses the config's incremental cache, and main deletes the caches first when
	// the range touches an input the differ cannot see (cacheBreaker).
	const wrapper = writeWrapperConfig(repoRoot, config, reportPath);
	let run: SpawnResult;
	try {
		run = deps.spawn(
			[
				join(repoRoot, "node_modules", ".bin", "stryker"),
				"run",
				wrapper,
				"--mutate",
				ranges.map((r) => `${r.file}:${r.start}-${r.end}`).join(","),
			],
			{ cwd: repoRoot, stdio: "inherit" },
		);
	} finally {
		rmSync(wrapper, { force: true });
	}
	const parsed = readReport(reportPath);
	// The report is one run's tmp state: remove it once read, on a verdict
	// or on an error, so no finished run leaves a report behind.
	rmSync(reportPath, { force: true });
	if ("error" in parsed)
		return { error: `${parsed.error} (exit ${run.exitCode})` };
	return verdict(parsed.report, ranges);
}

export async function main(
	argv: string[] = process.argv.slice(2),
	deps: DeltaDeps = realDeps,
): Promise<ExitCode> {
	const args = parseArgs(argv);
	if (args === null) {
		console.error("usage: bun run test:mutation:delta <base> [head]");
		return 2;
	}
	const repoRoot = REPO_ROOT;
	const started = deps.now();

	const git = gitRanges(repoRoot, args.base, args.head, deps);
	if ("error" in git) {
		console.error(`mutation delta gate: ${git.error}`);
		return 2;
	}

	const configs = await safeLoadConfigs(repoRoot, deps);
	if (!Array.isArray(configs)) {
		console.error(`mutation delta gate: ${configs.error}`);
		return 2;
	}

	const groups = configsFor(configs, addedRanges(git.diff));
	if (groups.length === 0) {
		console.log("no ranges: no changed file is mutated by a Stryker config");
		return 0;
	}

	const breaker = cacheBreaker(git.paths);
	if (breaker !== null) {
		try {
			const removed = clearCaches(deps.reportsDir);
			console.error(
				`mutation delta gate: ${breaker} changed, removed ${removed} incremental cache file(s)`,
			);
		} catch (e) {
			console.error(
				`mutation delta gate: cannot remove incremental caches: ${e instanceof Error ? e.message : String(e)}`,
			);
			return 2;
		}
	}

	const survivors: Survivor[] = [];
	let tested = 0;
	let ignoredStatic = 0;
	const runs = gateRuns(repoRoot, groups);
	for (const { config, ranges } of runs) {
		const v = runConfig(repoRoot, config, ranges, deps);
		if ("error" in v) {
			console.error(`mutation delta gate: ${v.error}`);
			return 2;
		}
		tested += v.tested;
		ignoredStatic += v.ignoredStatic;
		survivors.push(...v.survivors);
	}

	console.error(
		`mutation delta gate: ${groups.length} config(s) in ${runs.length} run(s), ${Math.round((deps.now() - started) / 1000)}s`,
	);
	// Always printed, also at 0: the reviewer must see that the wrapper skipped the
	// static mutants and how many a changed line lost to the skip.
	console.error(
		`mutation delta gate: static mutants ignored: ${ignoredStatic} (not run)`,
	);
	if (survivors.length > 0) {
		console.log(`mutation delta gate: FAILED (${survivors.length} survivors)`);
		for (const s of survivors)
			console.log(
				`${s.file}:${s.line} [${s.mutatorName}] ${s.replacement} (${s.status})`,
			);
		return 1;
	}
	console.log(
		`mutation delta gate: passed (${tested} mutants tested in changed lines, 0 survivors)`,
	);
	return 0;
}

if (import.meta.main) process.exit(await main());

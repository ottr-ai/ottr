// The shared base for all fourteen mutation configs. The factory lives here and not in
// stryker.config.mjs so a wrapper run evaluates exactly one factory call with its own cap:
// every config file calls makeBaseConfig once, so every run logs exactly one concurrency
// line, and the logged slot count is the count the run uses (OTTR-886 send-back).
import { rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	acquireMutationLock,
	cappedConcurrency,
	isStrykerRun,
	sandboxTempDirName,
	sweepSandboxProcesses,
} from "./stryker-load.mjs";

// One mutation run at a time on a worker: every Stryker run imports this module, so the
// host-global lock (/tmp/ott-stryker.lock) serializes all fourteen Stryker runs here. A second run
// waits and logs; a lock from a killed run is taken over. Only a run takes the lock, never a
// plain import: a tool that reads the configs to learn their mutate arrays
// (scripts/mutation-delta.ts) must not hold the lock its own Stryker children then wait for
// (OTTR-366). The lock stays host-global even though the sandbox below is per checkout, so
// parallel runs on loaded hosts keep waiting instead of mass-timing-out (2026-09-30 review).
// OTTR-1211: a run's TMPDIR points into its private scratch dir (src/runner.ts,
// src/workers.ts), so the lock root reads OTTR_TMP_ROOT — the host temp root the run
// carries beside the redirect — and stays host-global there, where GET /stats reads it.
const mutationLockBase = join(
	process.env.OTTR_TMP_ROOT ?? tmpdir(),
	"ott-stryker",
);
// The sandbox parent is per checkout and wiped at run start (OTTR-500): the machine-global
// parent let a killed run's leftover sandbox hold a foreign or stale tree, and Stryker's
// per-test stage 1 then skipped the missing files and ran mutants against it. Different
// checkouts hash to different parents, and while a run holds the lock no other run is active,
// so the wipe of this checkout's parent cannot touch a concurrent run. Only a run wipes,
// never a plain import (same isStrykerRun gate as the lock).
const tempDirName = sandboxTempDirName();
if (isStrykerRun()) {
	acquireMutationLock(mutationLockBase);
	rmSync(tempDirName, { recursive: true, force: true });
	// A timed-out or killed mutant run leaves its bun -e test children spinning at full CPU
	// (OTTR-1244): Stryker kills the bun test process hard, the preload's process.exit is
	// single, and the children are reparented to pid 1. At run end, sweep the leftovers
	// named by this checkout's sandbox parent. The line always prints — a normal run
	// reports zero leftovers — and writeSync(1, ...) is deliberate: console.log at exit may
	// not flush a piped stdout, writeSync does.
	process.on("exit", () => {
		const { killed, failed } = sweepSandboxProcesses(tempDirName);
		writeSync(
			1,
			`[stryker] sandbox sweep: killed ${killed} leftover process(es), ${failed} kill attempt(s) failed\n`,
		);
	});
}

// Mutation testing: `bun run test:mutation` runs the ten area configs (store, supervisor,
// workers, vm, git, ui, integrations, insights, ops, rest), then the four module configs
// (release, turn, worktree, update-image). stryker.config.mjs keeps the full mutate set as
// the reference universe and is no longer run by the script.
// @hughescr/stryker-bun-runner runs bun test with per-test coverage: each mutant runs only the
// tests that reach it, and unreached mutants are reported NoCoverage. The 2026-09-30 retry
// blocker (a mangled Windows preload path) is gone: releases 1.5/1.6 fixed it and mutation runs
// are Linux-only since the ulimit days anyway. Measured at 053838a (2026-11-04): the turn run
// fell 4.5 h -> 66 min with 99.75% identical verdicts; 42 mutants turned NoCoverage and 7
// order-dependent kills in turn.test.ts became survivors.

/**
 * The base mutation config with its concurrency computed for `cap`. Each config file calls
 * this exactly once at its module load, so a run computes and logs its concurrency once.
 */
export function makeBaseConfig(cap) {
	return /** @type {import("@stryker-mutator/api/core").PartialStrykerOptions} */ ({
		appendPlugins: ["@hughescr/stryker-bun-runner"],
		testRunner: "bun",
		bun: {
			// Bounds the dry run's single `bun test` process (the full sequential suite; measured
			// 8 m 16 s quiet at 053838a and 17 m 0 s on the loaded worker at d6f0a9dd+ (OTTR-1191,
			// 2026-11-22) — the runner warns once a dry run passes 80% of this budget). Mutant runs
			// get Stryker's per-mutant budget instead: timeoutMS + timeoutFactor x the dry-run time
			// of their covering tests.
			timeout: 3_600_000,
			// Replaces the command runner's `ulimit -d 2097152`: the runaway mutants in the stdout
			// line-split loop of src/workers.ts must not OOM the host and falsely kill neighbor
			// A bun test child over the 2 GB ceiling is killed and scored Timeout
			// (detected), like the ulimit OOM abort was Killed before. ulimit is POSIX-only, so
			// mutation runs needed Linux; the RSS ceiling works everywhere the runner does.
			maxChildRss: 2_147_483_648,
			// bun 1.4.5 ignores bunfig [test].timeout (probe: a 6 s test still dies at 5.01 s
			// with timeout = 20000 present, from cwd and via --config), so the dry run's
			// per-test default was bun's built-in 5000 ms and the instrumented slow tests
			// aborted every dry run (OTTR-1191, 4 attempts at d6f0a9dd). This flag sets the
			// real per-test default for every run: 60 s is ~15x the observed instrumented cost
			// of the slowest single call ("api slow: GET /api/state took 3888 ms") and still
			// bounds a hung test. Mutant verdicts are unaffected: Stryker's own budget
			// (timeoutMS + timeoutFactor) kills the run before this matters.
			bunArgs: ["--timeout=60000"],
		},
		coverageAnalysis: "perTest",
		// Mutant runs bail at the first failing test (Stryker's default), so a killed mutant pays
		// only its covering tests up to the killer. The dry run never bails. worktree.test.ts and
		// release.test.ts drive real git repos and stay isolated into their own configs, so only the
		// matching module's mutants pay for them.
		// Incremental, one cache file per config: all fourteen configs share this base module, so the
		// single default path would let one run reuse another config's verdicts (why incremental
		// was off). With perTest coverage the cache tracks changed tests too (the command runner's
		// R8-3 staleness is gone). Release reviews run --force so a release never reuses verdicts
		// across fixture, config, dependency or Stryker-version changes the differ cannot see
		// (docs/ARCH-REVIEWS.md "Delta gate").
		// Rerun scope is unverified (2026-11-06 at f945b0a, per-file cache diffs on the warm main
		// cache): a run with no edit still dropped 58 cached results across 5 files (scheduler,
		// store, orphans, webpush, session), and after editing one template literal in
		// src/webpush.ts the 5 cached Survived mutants on that line were reused, not rerun. Whether
		// a source or test edit reruns exactly its own mutants stays open.
		incremental: true,
		incrementalFile: "reports/stryker-incremental-main.json",
		// The board's git snapshot of these caches (docs/specs/mutation-cache.md, OTTR-1488):
		// MBs of JSON the sandbox never needs.
		ignorePatterns: ["/.mutation-cache"],
		// Stryker worker count = cappedConcurrency(cap): half of the host CPUs
		// (os.availableParallelism()), at least 1, lowered at run start to what the worker's free
		// cgroup v2 memory allows (400 MiB per slot, 1 GiB reserve), so a run cannot push a shared
		// worker into an OOM kill; STRYKER_CONCURRENCY wins when set. 2026-11-12 measurement on
		// the 8 GiB worker image (mutate src/app.ts:1800-2100, 274 mutants): 12 slots peaked at
		// 4222 MiB and OOM-killed worker-b while it also ran other turns; 6 slots peaked at
		// 2974 MiB with the same 156 kills, so one slot costs ~300 MiB. Capped at the measured 24: each
		// worker runs under the 2 GB cap, the 421-mutant uniform sample kept every verdict identical
		// at c8/c16/c24, while 48 slots produced 5 false timeouts from CPU saturation, so do not
		// raise the cap without re-measuring. The 2026-10-13 exit-137 run
		// deaths were never memory: a guard mutant signalled the whole process group until a fake kill
		// was injected (fixed the same day). On a loaded machine inflated
		// run times can still mass-time-out past the budget (2026-09-30 review; a full clean base pass
		// once measured ~4 h at 8, 2026-10-13).
		concurrency: cappedConcurrency(cap),
		// Budget per run = timeoutMS + timeoutFactor x dry-run net time. The sandbox is a cold copy in
		// %TEMP%, so runs inflate past the standalone suite time; the 5 s / 1.5x default was too tight.
		timeoutMS: 10000,
		timeoutFactor: 2,
		// The dry run (full sequential suite, then each test file alone) took 260 s standalone on a quiet
		// host at 16b3326; the cold sandbox crossed Stryker's 5-minute default (2026-10-30 v0.2.0 review).
		// On the loaded worker its full pass alone took 17 m before the per-file stage even started
		// (OTTR-1191, 2026-11-22), so 45 min covers that pass, the per-file stage, and the observed
		// ~3x machine variance.
		dryRunTimeoutMinutes: 45,
		// Sandbox outside any repo: a mutant that drops git()'s cwd must fail there, not run git in this
		// repo. Per checkout and wiped at run start (OTTR-500, see the header above).
		tempDirName,
		// TypeScript 7's JS API has no parseConfigFileTextToJson, which Stryker 10's sandbox tsconfig
		// rewrite calls. Our tsconfig has no extends/references to rewrite, so point it at a missing file.
		tsconfigFile: "no-tsconfig-rewrite.json",
		mutate: [
			"src/**/*.ts",
			// Worker policy (notification defaults, client matching): unit-tested via a fake
			// `self` in sw.test.js. .js and untyped, so it is listed explicitly.
			"src/ui/sw.js",
			"extension/**/*.ts",
			// Test files are never mutants: extension/tracker.test.ts matched extension/**/*.ts (R8-6).
			"!**/*.test.ts",
			// mutated by stryker.worktree.config.mjs, the only run that pays for its git-backed tests
			"!src/worktree.ts",
			// mutated by stryker.release.config.mjs, the only run that pays for its git-backed tests
			"!src/release.ts",
			// mutated by stryker.turn.config.mjs, the only run that pays for its store-backed suite
			"!src/turn.ts",
			// ponytail: no unit seam, Bun.serve starts on import; covered by scripts/boot-smoke.ts (bun run check).
			// Upgrade: start the server only under `import.meta.main`, then test the handlers.
			"!src/server.ts",
			// CLI entry (OTTR-973): the import.meta.main-guarded vm-runner probe. Its body runs a
			// sandbox job and exits, so it has no unit seam and its mutants are NoCoverage noise;
			// before the guard its top-level run killed the dry run, because the bun-runner's
			// coverage preload imports every mutated module.
			"!src/vmValidateSmoke.ts",
			// Prose for the model; killing its mutants would take tests that pin wording.
			"!src/prompts.ts",
			// Not mutated, on purpose:
			// - src/ui/app.tsx, src/ui/settings.tsx, src/ui/kit.tsx (.tsx, so "src/**/*.ts" skips them): the
			//   React render tree plus browser I/O (fetch, FileReader, localStorage). bun test has no DOM
			//   renderer and a component harness would be new dependencies. Move pure policy into a tested
			//   .ts module (e.g. src/ui/models.ts) instead of growing these files.
			// - src/app.ts: createApp(deps) is importable and src/app.test.ts drives it in-process (no
			//   Bun.serve on import), but the file is thousands of lines of route wiring, and each mutant
			//   would pay for the whole app suite. Policy belongs in a mutated module with its own tests
			//   (src/alate.ts, src/scheduler.ts), and app.ts keeps only the wiring.
			"!src/app.ts",
		],
		reporters: ["clear-text", "progress"],
		// break = the 2026-10-31 measured score at 16b3326 (76.48%, 14,098 mutants) rounded down; it was
		// 74 from the 2026-10-14 clean measured score (74.89%). Raise it when the score
		// rises. The 2026-10-13 99.42 did not reproduce on this worker (873 survivors over 7,034
		// mutants; planted-survivor probes pass the whole suite here, so this host's verdicts are
		// honest); on 2026-10-14 the break was lowered to the measured score by decision. The
		// 2026-10-12 score (86.83) was not adopted: it reused cached results and counted
		// EADDRINUSE-failed concurrent runs as kills. The 2026-09-30 baseline (64) predates the
		// killing tests the 2026-10-12 review follow-up added. --bail also ended the OOM deaths:
		// full-suite runs of killed mutants accumulated leaked test servers until the host OOM-killed
		// the run (~1,430 tested in, at every concurrency tried).
		thresholds: { high: 80, low: 60, break: 76 },
	});
}

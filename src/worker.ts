import { homedir, tmpdir } from "node:os";
import {
	CACHE_SWEEP_INTERVAL_MS,
	projectCacheRoots,
	projectSubDirs,
	sweepCacheRootsLog,
} from "./cachesweep.ts";
import { limitGpuDevice } from "./gpuDevice.ts";
import { auditProvisioned, rulesDirEntries } from "./provision.ts";
import { bootRunCgroups, parseRunLimits } from "./runLimits.ts";
import { trackReport } from "./runner.ts";
import {
	formatBytes,
	sweepTmpDirsLogged,
	touchRunMarkers,
} from "./tmpsweep.ts";
import {
	bootDataRoots,
	bootTurnIsolation,
	ensureForkCapacity,
	isolationEnabled,
	runDataRoots,
	turnHomesRoot,
	workspaceRoot,
} from "./turnUid.ts";
import { serveWorker } from "./workers.ts";

// Import-safe: Stryker's bun runner eagerly imports every mutated file to prime per-test
// coverage (coverage-preload.js in @hughescr/stryker-bun-runner 1.6), and a top-level exit
// there kills the whole test run — try/catch cannot catch process.exit. The guard keeps the
// entry behavior: `bun src/worker.ts` still fails closed without a token, and the runner's
// mutants on this guard stay killed through the worker.ts spawn test in src/workers.test.ts.
if (import.meta.main) {
	// Fail closed: without the token the 0.0.0.0 /run endpoint lets any client run argv.
	const token = process.env.OTTR_WORKER_TOKEN;
	if (!token) {
		console.error("OTTR_WORKER_TOKEN is required");
		process.exit(1);
	}

	// OTTR-754: build the server first so serving starts at once and the sweep can see
	// this worker's live turn start times before it deletes anything.
	// OTTR-994: the boot steps of the per-project turn identity run first (they are
	// top-dir cheap): the shared home becomes traversable-not-listable for turn uids,
	// the flat state dirs omp writes through the pin's links become sticky-writable,
	// and the dirs of the projects with a turn home take their project uid under the
	// shared roots; every other entry there (alate's .alate, the mirror CA) keeps its
	// owner. A non-root daemon gets one off note and no change.
	// OTTR-1631: boot keeps both roots (bootDataRoots) — its per-root pass
	// respects the protected layout (a marked project dir is re-rooted, its
	// tree is never chowned) — while the per-run close is /data only
	// (runDataRoots): a /workspace/<project> close handed the checkout
	// (.git/config, .git/hooks, .git/refs) to the turn for the run-prep
	// window (OTTR-1632's live measurement).
	for (const note of bootTurnIsolation(
		homedir(),
		bootDataRoots(),
		turnHomesRoot(),
	))
		console.log(`turn-uid: ${note}`);
	if (isolationEnabled()) {
		const forkNote = ensureForkCapacity();
		if (forkNote !== null) console.log(`turn-uid: ${forkNote}`);
	}
	for (const note of limitGpuDevice()) console.log(`gpu: ${note}`);
	// OTTR-1366 (docs/specs/turn-resource-limits.md): each run gets its own cgroup with
	// a CPU cap and a process cap when this container's cgroup is writable; the run
	// tag and the scratch cap work either way.
	const { limits: runLimits, notes: limitNotes } = parseRunLimits(process.env);
	for (const note of limitNotes) console.log(note);
	const runCgroups = await bootRunCgroups();
	const capsText = `cpu ${runLimits.cpuMax || "off"}, pids ${runLimits.pidsMax || "off"}, scratch ${runLimits.scratchMaxBytes ? formatBytes(runLimits.scratchMaxBytes) : "off"}`;
	console.log(
		runCgroups.enabled
			? `run limits: run cgroups on (${capsText})`
			: `run limits: run cgroups off (${runCgroups.reason}); the run tag and the scratch cap stay on (${capsText})`,
	);
	const server = serveWorker({
		runCgroups,
		runLimits,
		port: Number(process.env.WORKER_PORT) || 8787,
		token,
		// The provision guard audits this container's shared home when a run settles
		// (docs/specs/turn-provision-guard.md); the spawn-time rules capture scopes the
		// untracked scan to entries the run itself added.
		auditProvisioned: (sinceMs, rulesAtStart) =>
			auditProvisioned(homedir(), sinceMs, rulesAtStart),
		rulesAtStart: () => rulesDirEntries(homedir()),
		trackReport,
		// OTTR-994: root daemons give every turn its project's uid and turn home
		// (docs/specs/worker-turn-uid-isolation.md).
		turnUid: isolationEnabled()
			? {
					homesRoot: turnHomesRoot(),
					workerHome: homedir(),
					dataRoots: runDataRoots(),
					workspaceRoot: workspaceRoot(),
				}
			: null,
	});

	// OTTR-754: the sweep passes the live turn starts so a running turn's /tmp
	// scratch survives, and logs each removal line for the worker's own console.
	// OTTR-1295: each pass also refreshes the live runs' liveness markers, so a
	// sibling worker sharing the turn-homes volume keeps a live foreign scratch.
	const sweep = (): void => {
		touchRunMarkers(server.runScratches());
		sweepTmpDirsLogged(tmpdir(), { liveTurnStarts: server.runStarts() });
	};
	sweep();
	setInterval(sweep, 60 * 60 * 1000);

	// OTTR-1211: the daily cache sweep — TTL and cap per project's turn-home cache —
	// plus the aged sweep of each project's per-card tmp dirs, so a scratch orphaned
	// by a dead worker still goes. The hourly /tmp sweep above stays the safety net;
	// the live run starts guard keeps a running turn's scratch in both. OTTR-1295:
	// the tick refreshes this daemon's live runs' markers first, so a sibling
	// worker's tick over the same volume reads fresh markers and keeps the scratch.
	const cacheSweep = (): void => {
		touchRunMarkers(server.runScratches());
		const starts = server.runStarts();
		for (const tmp of projectSubDirs(turnHomesRoot(), "tmp"))
			sweepTmpDirsLogged(tmp, { liveTurnStarts: starts });
		sweepCacheRootsLog(projectCacheRoots(turnHomesRoot()));
	};
	cacheSweep();
	setInterval(cacheSweep, CACHE_SWEEP_INTERVAL_MS);

	// The shared home is no longer a provisioning input (docs/specs/worker-list-isolation.md),
	// so startup has nothing to pre-warm from: a project's first turn here installs its tools
	// inline from the lists the board sends on its /run request. Serving already started.

	process.on("SIGINT", () => {
		server.stop(true);
		process.exit(0);
	});
	process.on("SIGTERM", () => {
		server.stop(true);
		process.exit(0);
	});
}

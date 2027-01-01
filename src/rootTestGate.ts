// The root test gate (docs/specs/root-only-test-gate.md): the board's merge
// push for this project dispatches the root-only test files as guest-root jobs
// in the disposable microVM validation runner before it fast-forwards and
// pushes, so a new root-only failure is red before the merge and the uid-0
// evidence is produced, not promised.
//
// Fail-safe shape: the gate has no silent path. A missing runner, a missing
// card worktree, a pack failure, a runner error, a failed guest control, a
// guest without the root marker, a timeout, and a red exit all fail the gate,
// and a red gate parks the card before anything is fast-forwarded or pushed.
//
// The archive is sealed: `git archive` runs through openGitStub's stub gitdir
// (no repo config, no info/attributes), so a planted filter driver in the
// worker-writable .git/config cannot execute at pack time, like the sync
// gate's extractSnapshot.
//
// Only this project's merges run the gate: the file list and the guest bake
// are this repo's. Other projects' merges keep their own flow
// (docs/specs/root-only-test-gate.md, cross-project scope).

import { childDatabaseEnv } from "./childEnv.ts";
import { errmsg } from "./errmsg.ts";
import { type ProcSpawn, runSandboxJob } from "./sandboxRun.ts";
import type { GitAnchor, GitStub } from "./worktree.ts";
import { GIT_CONFIG_PINS, openGitStub } from "./worktree.ts";

/** The only project whose merges run the gate: the repo the gate's file list
 *  and the guest bake belong to. */
export const ROOT_GATE_PROJECT = "ottr";

/** The uid-fixture test files the gate runs in the VM's first job. */
export const ROOT_GATE_FILES = [
	"src/canaryTurn.test.ts",
	"src/gpuDevice.test.ts",
	"src/hostFaults.test.ts",
	"src/mainCheckout.test.ts",
	"src/mergeHome.test.ts",
	"src/mergeTurnUid.security.test.ts",
	"src/sandboxRun.test.ts",
	"src/syncGate.test.ts",
	"src/tmpsweep.test.ts",
	"src/turnHomeProbe.worker.test.ts",
	"src/turnUid.test.ts",
] as const;

/** The heavier fully-gated files, one job each: the guest cap is 600 s per job, and one
 *  file here can spend minutes on the single guest vCPU. */
export const ROOT_GATE_HEAVY_FILES = [
	"src/loosePack.test.ts",
	"src/release.test.ts",
	"src/workers.test.ts",
	"src/worktree.test.ts",
] as const;

/** Name-filtered jobs: whole files too large for the guest cap, run with bun
 *  test's -t filter over the root-gated tests only, so a regression in them
 *  still reaches the gate (the OTTR-1353 recovery fixture). */
export const ROOT_GATE_FILTERED = [
	{ file: "src/turn.test.ts", filter: "under a root runner" },
	{
		file: "src/runner.test.ts",
		filter: "a second-uid local run writes only its layer copy",
	},
] as const;

/** Files whose root behavior the VM gate does not cover, with the reason the
 *  drift check (scripts/check-root-test-list.ts) accepts them. */
export const ROOT_GATE_EXCLUDED: Record<string, string> = {
	"src/app.test.ts":
		"root-sensitive by contention only (the OTTR-1379 bound): the rebuild perf under root runs is card OTTR-1442; the turn-uid gates cover it meanwhile",
	"src/server.sweepSeen.test.ts":
		"root-sensitive board boot paths; the turn-uid gates cover it",
	"src/mergeTurnUid.test.ts":
		"runs the root branches by mocking process.getuid, so it executes under every uid already",
	"src/apt.test.ts":
		"the root-apt legs run apt-get installs and need the network and the host apt state; the guest has no network",
	"src/ompStatsMirror.test.ts":
		"skips when the uid is 0 by design; a guest-root job would skip it",
	"src/runLimits.test.ts":
		"skips when the uid is 0 by design; a guest-root job would skip it",
	"src/turnPackages.test.ts":
		"uid-conditional fixture modes only; the file passes under every uid",
	"src/turnHomeProbe.test.ts":
		"getuid rides a probe payload field; the file gates no test on it",
	"scripts/check-root-test-list.test.ts":
		"the drift check's own fixture text names the markers it scans for",
	"scripts/root-gate-acceptance.test.ts":
		"the acceptance script's plant fixture text names the markers; the test only exercises argument parsing",
};

/** The guest prelude: the job home the guest bake ships (/home/job) may be
 *  absent in an older bake, and the fixtures need a git identity — the guest
 *  env allowlist carries no identity. */
const GATE_PRELUDE = [
	"mkdir -p /home/job",
	"git config --global user.name Ottr",
	"git config --global user.email root-gate@ottr.invalid",
].join(" && ");

const gateArgv = (bunArgs: readonly string[]): string[] => [
	"sh",
	"-c",
	`${GATE_PRELUDE} && bun test --timeout 60000 ${bunArgs.join(" ")}`,
];

export interface RootGateRequest {
	/** The calling project; names the runner's run dir and the /data record. */
	project: string;
	/** The calling card, for the runner's System view naming. */
	taskId?: string;
	/** The card worktree, whose committed HEAD the gate packs. A merge agent
	 *  that removed it fails the gate closed: there is no tree whose
	 *  dependencies provably match the archived code (the push itself stays
	 *  worktree-optional; only the gate needs the tree). */
	worktree: string;
	/** The worktree's derived Git anchor (gitAnchor(project path, worktree)):
	 *  the pack reads the repository through the anchor, so a planted .git
	 *  pointer that names another repository refuses the pack instead of
	 *  archiving that repository as root (OTTR-1574). */
	anchor?: GitAnchor;
	/** Test seams: the plain spawn the tar append uses, the sealed-git spawn,
	 *  the stub factory, the runner fetch, the env, the id and data roots. */
	spawnImpl?: ProcSpawn;
	gitSpawn?: (argv: string[]) => Promise<{
		code: number;
		stdout: Uint8Array;
		stderr: string;
	}>;
	gitStubFactory?: typeof openGitStub;
	fetchImpl?: typeof fetch;
	env?: NodeJS.ProcessEnv;
	idFactory?: () => string;
	dataRoot?: string;
}

export type RootGateResult =
	| {
			ok: true;
			totalMs: number;
			jobs: number;
			/** The `(fail)` lines of tests that were green when their job ran again. */
			redOnce: string[];
	  }
	| {
			ok: false;
			reason: string;
			/** The failing job's captured test output (its tails). */
			output?: string;
			/** A red exit of bun test: the tests ran and failed, so the merge turn
			 *  can fix them in its own worktree (the OTTR-1574 requeue). Every other
			 *  false is a gate fault, which parks the card. */
			testsRed?: true;
			totalMs: number;
			jobs: number;
	  };

/** Builds the gate's spawn pair: every `git archive` goes through the sealed
 *  stub gitdir, the tar append and everything else through the plain spawn.
 *  The returned close deletes the stub; the caller runs it on every path —
 *  the held admin-entry descriptor must not leak past the pack (OTTR-1574
 *  finding 35). */
async function gateSpawns(o: RootGateRequest): Promise<{
	packSpawn: ProcSpawn;
	failed: string | null;
	closeStub: (() => void) | null;
}> {
	let stub: GitStub | null = null;
	let stubFailure: string | null = null;
	try {
		const opened = await (o.gitStubFactory ?? openGitStub)(
			o.worktree,
			false,
			o.anchor,
		);
		if ("run" in opened) stub = opened;
		else stubFailure = opened.stderr.trim();
	} catch (err) {
		stubFailure = err instanceof Error ? err.message : String(err);
	}
	if (stub === null)
		return {
			packSpawn: async () => ({
				code: 1,
				stdout: new Uint8Array(),
				stderr: "",
			}),
			failed:
				stubFailure ??
				"the sealed archive could not be prepared for an unknown reason",
			closeStub: null,
		};
	const plainSpawn: ProcSpawn =
		o.spawnImpl ??
		(async (argv) => {
			const proc = Bun.spawn(argv, {
				env: childDatabaseEnv(),
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
			});
			const [stdout, stderr] = await Promise.all([
				new Response(proc.stdout).arrayBuffer(),
				new Response(proc.stderr).text(),
			]);
			return {
				code: await proc.exited,
				stdout: new Uint8Array(stdout),
				stderr,
			};
		});
	const gitSpawn =
		o.gitSpawn ??
		(async (argv: string[]) => {
			const proc = Bun.spawn(argv, {
				cwd: o.worktree,
				env: {
					...childDatabaseEnv(),
					GIT_DIR: stub.dir,
					GIT_OBJECT_DIRECTORY: stub.objectsDir,
					GIT_NO_LAZY_FETCH: "1",
				},
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
			});
			const [stdout, stderr] = await Promise.all([
				new Response(proc.stdout).arrayBuffer(),
				new Response(proc.stderr).text(),
			]);
			return {
				code: await proc.exited,
				stdout: new Uint8Array(stdout),
				stderr,
			};
		});
	const packSpawn: ProcSpawn = async (argv) => {
		// runSandboxJob's archive call: ["git", "-C", checkout, "archive", "--", ref].
		if (argv[0] === "git" && argv[3] === "archive") {
			const ref = argv[5] ?? "HEAD";
			return gitSpawn([
				"git",
				...stub.pins,
				...GIT_CONFIG_PINS,
				"archive",
				"--",
				ref,
			]);
		}
		return plainSpawn(argv);
	};
	return { packSpawn, failed: null, closeStub: () => stub.close() };
}

/** How long a job waits for a free VM. In a pool of one, all jobs need about 5 minutes. */
const BUSY_WAIT_MS = 30 * 60_000;

/** What the card log and the fix turn get of one red job, from its end. */
const OUTPUT_CHARS = 8_000;

type JobResult =
	| { kind: "pass"; redOnce?: string[] }
	| {
			kind: "fail";
			reason: string;
			output?: string;
			testsRed?: true;
	  };

/** A job with a red test runs once more in a fresh VM. A test with a clock falls over on a
 *  busy host now and then, and each time that costs a whole merge turn. Red twice is red,
 *  and a gate fault never runs again. */
async function runJob(
	argv: string[],
	o: RootGateRequest,
	packSpawn: ProcSpawn,
): Promise<JobResult> {
	const first = await runJobOnce(argv, o, packSpawn);
	if (first.kind === "pass" || first.testsRed !== true) return first;
	const second = await runJobOnce(argv, o, packSpawn);
	if (second.kind === "fail") return second;
	const red = first.output?.match(/^\(fail\) .*$/gm) ?? [];
	return { kind: "pass", redOnce: [...new Set(red)] };
}

/** One validation job over one group's argv, with every failure named. */
async function runJobOnce(
	argv: string[],
	o: RootGateRequest,
	packSpawn: ProcSpawn,
): Promise<JobResult> {
	const r = await runSandboxJob({
		project: o.project,
		taskId: o.taskId,
		argv,
		cwd: "/target",
		asRoot: true,
		checkout: o.worktree,
		ref: "HEAD",
		spawnImpl: packSpawn,
		fetchImpl: o.fetchImpl,
		env: o.env,
		idFactory: o.idFactory,
		dataRoot: o.dataRoot,
		cleanupDir: true,
		busyWaitMs: BUSY_WAIT_MS,
		// The other jobs still run: a throw must not end the gate before them.
	}).catch((err: unknown) => ({ ok: false as const, error: errmsg(err) }));
	if (!r.ok) return { kind: "fail", reason: r.error };
	const v = r.result;
	if (v.error) return { kind: "fail", reason: v.error };
	if (v.missingControl !== null || (v.selfCheck !== null && !v.selfCheck.ok))
		return {
			kind: "fail",
			reason: `the guest's controls failed${
				v.missingControl !== null ? ` (${v.missingControl})` : ""
			}`,
			output: v.job?.stderrTail,
		};
	if (v.job === null)
		return {
			kind: "fail",
			reason: "the guest never ran the job",
		};
	if (v.job.asRoot !== true)
		return {
			kind: "fail",
			reason:
				"the runner or guest predates root jobs; the run is not uid-0 evidence",
			output: v.job.stderrTail,
		};
	if (v.job.timedOut)
		return {
			kind: "fail",
			reason: "the job timed out at the guest's 600 s cap",
			output: v.job.stderrTail,
		};
	if (v.job.exitCode !== 0) {
		// Up to 64 KiB of each stream: a fix needs no lines of passed tests.
		const output = `${v.job.stdoutTail}\n${v.job.stderrTail}`
			.split("\n")
			.filter((l) => !/^\((pass|skip)\) /.test(l))
			.join("\n")
			.trim()
			.slice(-OUTPUT_CHARS);
		return {
			kind: "fail",
			reason: `bun test exited ${v.job.exitCode}`,
			// A failed test gets a fix turn; a setup that broke before bun is a gate
			// fault. The requeue decision reads this fact, never the reason text.
			testsRed: /^\(fail\) /m.test(output) ? true : undefined,
			output: output || undefined,
		};
	}
	return { kind: "pass" };
}

/** Runs the gate: one guest-root VM job per group over the card worktree's
 *  committed HEAD, every failure named. The jobs run at the same time, because the
 *  card holds the project's only merge place meanwhile; the runner's pool
 *  (OTTR_VM_MAX) decides how many, and the others wait for a free VM. */
export async function runRootTestGate(
	o: RootGateRequest,
): Promise<RootGateResult> {
	const startedAt = Date.now();
	const { packSpawn, failed, closeStub } = await gateSpawns(o);
	if (failed !== null)
		return {
			ok: false,
			reason: failed,
			totalMs: Date.now() - startedAt,
			jobs: 0,
		};
	try {
		const jobArgvs = [
			gateArgv(ROOT_GATE_FILES),
			...ROOT_GATE_HEAVY_FILES.map((file) => gateArgv([file])),
			...ROOT_GATE_FILTERED.map((j) =>
				gateArgv([j.file, "-t", JSON.stringify(j.filter)]),
			),
		];
		const results = await Promise.all(
			jobArgvs.map((argv) => runJob(argv, o, packSpawn)),
		);
		const totalMs = Date.now() - startedAt;
		const jobs = jobArgvs.length;
		const red = results.filter((r) => r.kind === "fail");
		if (red.length === 0)
			return {
				ok: true,
				totalMs,
				jobs,
				redOnce: results.flatMap((r) =>
					r.kind === "pass" ? (r.redOnce ?? []) : [],
				),
			};
		// A gate fault wins: the card gets a fix turn only when every failure is a red test.
		const faults = red.filter((r) => r.testsRed !== true);
		const named = faults.length > 0 ? faults : red;
		return {
			ok: false,
			reason: [...new Set(named.map((r) => r.reason))].join("; "),
			output: red.flatMap((r) => r.output ?? []).join("\n") || undefined,
			testsRed: faults.length === 0 ? true : undefined,
			totalMs,
			jobs,
		};
	} finally {
		// The stub dies with the gate on every path (finding 35).
		closeStub?.();
	}
}

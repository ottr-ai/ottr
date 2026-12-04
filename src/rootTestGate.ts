// The root test gate (docs/specs/root-only-test-gate.md): the board's merge
// push runs the repo's root-only test files as a guest-root job in the
// disposable microVM validation runner before it fast-forwards and pushes, so
// a new root-only failure is red before the merge and the uid-0 evidence is
// produced, not promised. The VM is the containment: it mounts only the packed
// checkout, the scratch and the result drive, and the guest agent writes the
// result after the job exits, so the job cannot forge it.
//
// The gate never requires the card worktree: a merge agent may remove it
// before it reports, so the second pack candidate archives the task branch
// from the main repo's object store, the same fallback the push itself takes.

import { type ProcSpawn, runSandboxJob } from "./sandboxRun.ts";

/** The uid-fixture test files the gate runs in the VM's first job. */
export const ROOT_GATE_FILES = [
	"src/canaryTurn.test.ts",
	"src/mainCheckout.test.ts",
	"src/mergeHome.test.ts",
	"src/mergeTurnUid.security.test.ts",
	"src/syncGate.test.ts",
	"src/tmpsweep.test.ts",
	"src/turnHomeProbe.worker.test.ts",
	"src/turnUid.test.ts",
] as const;

/** The heavier root-gated files, as a second job: the guest cap is 600 s per
 *  job, and one file here can spend minutes on the single guest vCPU. */
export const ROOT_GATE_HEAVY_FILES = [
	"src/release.test.ts",
	"src/workers.test.ts",
	"src/worktree.test.ts",
] as const;

/** Files whose root behavior the VM gate does not cover, with the reason the
 *  drift check (scripts/check-root-test-list.ts) accepts them. */
export const ROOT_GATE_EXCLUDED: Record<string, string> = {
	"src/app.test.ts":
		"root-sensitive by contention only (the OTTR-1379 bound); the turn-uid gates cover it",
	"src/server.sweepSeen.test.ts":
		"root-sensitive board boot paths; the turn-uid gates cover it",
	"src/turn.test.ts":
		"the whole file exceeds the guest's 600 s job cap; its OTTR-1353 root fixture runs in the merge recovery's own tests",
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
};

const GATE_IDENTITY = [
	"git config --global user.name Ottr",
	"git config --global user.email root-gate@ottr.invalid",
].join(" && ");

const gateArgv = (files: readonly string[]): string[] => [
	"sh",
	"-c",
	`${GATE_IDENTITY} && bun test --timeout 60000 ${files.join(" ")}`,
];

export interface RootGateRequest {
	/** The calling project; names the runner's run dir and the /data record. */
	project: string;
	/** The calling card, for the runner's System view naming. */
	taskId?: string;
	/** The card worktree; may be gone (a merge agent may remove it). */
	worktree: string;
	/** The main checkout, whose object store holds the task branch. */
	mainPath: string;
	/** The target's branch name, e.g. "main" for origin/main. */
	branch: string;
	/** Test seams, handed to every runSandboxJob call. */
	spawnImpl?: ProcSpawn;
	fetchImpl?: typeof fetch;
	env?: NodeJS.ProcessEnv;
	idFactory?: () => string;
	dataRoot?: string;
}

export type RootGateResult =
	| {
			ok: true;
			/** "no-runner" when no VM runner is configured: nothing ran, and the
			 *  card log says so — never a silent pass that looks like a gate run. */
			skipped: "no-runner" | null;
			totalMs: number;
			jobs: number;
	  }
	| {
			ok: false;
			reason: string;
			output?: string;
			totalMs: number;
			jobs: number;
	  };

interface PackCandidate {
	checkout: string;
	ref: string;
}

/** One validation job over one file group, falling back from the card worktree
 *  to the main repo's branch ref when the worktree is gone. A pack failure
 *  falls through to the next candidate; a job result — pass or fail — does not. */
async function runGroup(
	files: readonly string[],
	o: RootGateRequest,
	startedAt: number,
	jobs: number,
): Promise<
	| { kind: "pass"; totalMs: number; jobs: number }
	| { kind: "skip-no-runner"; totalMs: number; jobs: number }
	| {
			kind: "fail";
			reason: string;
			output?: string;
			totalMs: number;
			jobs: number;
	  }
> {
	const candidates: PackCandidate[] = [
		{ checkout: o.worktree, ref: "HEAD" },
		{ checkout: o.mainPath, ref: `refs/heads/${o.branch}` },
	];
	let lastError = "no pack candidate ran";
	for (const candidate of candidates) {
		const r = await runSandboxJob({
			project: o.project,
			taskId: o.taskId,
			argv: gateArgv(files),
			cwd: "/target",
			asRoot: true,
			checkout: candidate.checkout,
			ref: candidate.ref,
			spawnImpl: o.spawnImpl,
			fetchImpl: o.fetchImpl,
			env: o.env,
			idFactory: o.idFactory,
			dataRoot: o.dataRoot,
		});
		if (!r.ok) {
			lastError = r.error;
			// Only a pack failure may fall through to the main repo's branch:
			// a red or absent-runner answer is the gate's verdict, not a
			// reason to look for a friendlier tree.
			if (r.error.startsWith("git archive failed")) continue;
			if (r.error.includes("OTTR_VM_RUNNER_URL is not set"))
				return {
					kind: "skip-no-runner",
					totalMs: Date.now() - startedAt,
					jobs,
				};
			return {
				kind: "fail",
				reason: r.error,
				totalMs: Date.now() - startedAt,
				jobs,
			};
		}
		const v = r.result;
		const totalMs = Date.now() - startedAt;
		if (v.missingControl !== null || (v.selfCheck !== null && !v.selfCheck.ok))
			return {
				kind: "fail",
				reason: `the guest's controls failed${
					v.missingControl !== null ? ` (${v.missingControl})` : ""
				}`,
				output: v.job?.stderrTail,
				totalMs,
				jobs: jobs + 1,
			};
		if (v.job === null)
			return {
				kind: "fail",
				reason: "the guest never ran the job",
				totalMs,
				jobs: jobs + 1,
			};
		if (v.job.asRoot !== true)
			return {
				kind: "fail",
				reason:
					"the runner or guest predates root jobs; the run is not uid-0 evidence",
				output: v.job.stderrTail,
				totalMs,
				jobs: jobs + 1,
			};
		if (v.job.timedOut)
			return {
				kind: "fail",
				reason: "the job timed out at the guest's 600 s cap",
				output: v.job.stderrTail,
				totalMs,
				jobs: jobs + 1,
			};
		if (v.job.exitCode !== 0)
			return {
				kind: "fail",
				reason: `bun test exited ${v.job.exitCode}`,
				output: `${v.job.stdoutTail}${v.job.stderrTail}`.trim() || undefined,
				totalMs,
				jobs: jobs + 1,
			};
		return { kind: "pass", totalMs, jobs: jobs + 1 };
	}
	return {
		kind: "fail",
		reason: lastError,
		totalMs: Date.now() - startedAt,
		jobs,
	};
}

/** Runs the gate: one VM job per file group, every job as guest uid 0. The
 *  first group's no-runner answer skips the whole gate — the runner's
 *  configuration does not change between jobs. */
export async function runRootTestGate(
	o: RootGateRequest,
): Promise<RootGateResult> {
	const startedAt = Date.now();
	let jobs = 0;
	let totalMs = 0;
	for (const group of [ROOT_GATE_FILES, ROOT_GATE_HEAVY_FILES]) {
		const r = await runGroup(group, o, startedAt, jobs);
		jobs = r.jobs;
		totalMs = Math.max(totalMs, r.totalMs);
		if (r.kind === "skip-no-runner")
			return { ok: true, skipped: "no-runner", totalMs: r.totalMs, jobs };
		if (r.kind === "fail")
			return {
				ok: false,
				reason: r.reason,
				output: r.output,
				totalMs: r.totalMs,
				jobs,
			};
	}
	return { ok: true, skipped: null, totalMs, jobs };
}

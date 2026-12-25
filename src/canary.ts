/**
 * The post-roll canary (docs/specs/post-roll-canary.md): one canary turn for each pair of a
 * project and a classic worker, dispatched through the normal worker path with `canary: true`.
 * The worker runs every per-turn step, then src/canaryTurn.ts in place of omp. The board
 * keeps the newest report and a `canary-failed` notice record next to its home.
 */
import { randomBytes } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseCanaryFailure } from "./canaryTurn.ts";
import { errmsg } from "./errmsg.ts";
import type { CommitIdentity } from "./gitIdentity.ts";
import { deathLine, type RunHandle, startRun } from "./runner.ts";
import type { RunTokens } from "./runTokens.ts";
import type {
	CanaryReport,
	CanaryResult,
	CanaryView,
	RunResult,
} from "./types.ts";
import {
	checkoutFresh,
	git,
	gitAnchor,
	gitSecrets,
	redact,
} from "./worktree.ts";

/** At most this many canary turns run at the same time. */
const CONCURRENCY = 4;
/** The error text of one result is cut to this length. */
const ERROR_MAX = 500;
/** The notice record keeps at most this many failures. */
const RECORD_FAILURES_MAX = 20;
/** The state frame shows at most this many failure lines. */
const WARNING_LINES_MAX = 5;
/** The notice record's file name next to the board home (beside `seed-failed`). */
export const CANARY_RECORD = "canary-failed";
/** The last report's record beside the board home. Each finished run rewrites it and the
 *  controller loads it at construction, so the report survives a server restart. */
export const CANARY_LAST_RECORD = "canary-last";
/** The update script's rollback record, beside the canary record:
 *  `{ since, state: "running" | "done" | "failed", why, text }`. Only the script writes
 *  and removes it (a passed roll canary removes it), so a canary result of the board never
 *  hides a rollback the update ran for another reason. */
export const CANARY_ROLLBACK_RECORD = "canary-rollback";
/** A canary turn that runs longer than this is killed and fails at step `timeout`. */
export const CANARY_TURN_LIMIT_MS = 5 * 60_000;

export type CanarySource = CanaryReport["source"];
export type StartRun = typeof startRun;

export interface CanaryProject {
	name: string;
	path: string;
	store: { worktreesDir: string; sessionsDir: string };
}

/** A classic pool worker: the runner id GET /api/drain lists and its url. */
export interface CanaryWorker {
	id: string;
	url: string;
}

export interface CanaryDeps {
	projects: () => Iterable<CanaryProject>;
	/** The classic worker pool's shared token (workerFromEnv refuses a pool without one). */
	workerToken?: string;
	board: { url: string; token: string };
	runTokens: RunTokens;
	commitIdentity: () => CommitIdentity | null;
	/** Test seam; defaults to runner.ts startRun. */
	startRun?: StartRun;
	/** Test seam; defaults to CANARY_TURN_LIMIT_MS. */
	turnLimitMs?: number;
}

/** One canary run: every project on every worker in `workers`, four turns at a time. */
export async function runCanaries(
	deps: CanaryDeps,
	workers: readonly CanaryWorker[],
): Promise<CanaryResult[]> {
	const pairs = [...deps.projects()].flatMap((p) =>
		workers.map((w) => [p, w] as const),
	);
	const results: CanaryResult[] = new Array(pairs.length);
	let next = 0;
	const lane = async (): Promise<void> => {
		while (next < pairs.length) {
			const i = next++;
			const [project, worker] = pairs[i] as (typeof pairs)[number];
			results[i] = await canaryTurn(deps, project, worker);
		}
	};
	await Promise.all(
		Array.from({ length: Math.min(CONCURRENCY, pairs.length) }, lane),
	);
	return results;
}

async function canaryTurn(
	deps: CanaryDeps,
	project: CanaryProject,
	worker: CanaryWorker,
): Promise<CanaryResult> {
	const started = Date.now();
	const taskId = `canary-${randomBytes(6).toString("hex")}`;
	const wt = join(project.store.worktreesDir, taskId);
	const secrets = [...gitSecrets(), deps.board.token];
	if (deps.workerToken !== undefined) secrets.push(deps.workerToken);
	const result = (step: string | null, error = ""): CanaryResult => ({
		project: project.name,
		worker: worker.id,
		ok: step === null,
		step,
		// One line: a multi-line git or stderr text must not fail the notice sanitizer.
		error:
			step === null
				? null
				: redact(error, secrets)
						.replace(/[\p{Cc}]+/gu, " ")
						.trim()
						.slice(0, ERROR_MAX),
		ms: Date.now() - started,
	});
	let added = false;
	let dir: string | null = null;
	try {
		try {
			// The add's own checkout would run a filter a turn planted in the
			// turn-writable .git config or info/attributes (OTTR-994) as the
			// board's uid (the OTTR-1576 class): the add is no-checkout with a
			// deferred owner restore, and the file checkout runs through the
			// sealed stub.
			const add = await git(
				["worktree", "add", "--no-checkout", "--detach", wt, "HEAD"],
				project.path,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				true,
			);
			if (add.code !== 0)
				return result(
					"prepare",
					add.stderr.trim() || `git worktree add exited ${add.code}`,
				);
			added = true;
			await checkoutFresh(wt, gitAnchor(project.path, wt));
			dir = await mkdtemp(join(tmpdir(), "ottr-canary-"));
		} catch (err) {
			return result("prepare", errmsg(err));
		}
		const limitMs = deps.turnLimitMs ?? CANARY_TURN_LIMIT_MS;
		// A lost worker stream is the worker's fault, not the turn's (a real turn's
		// workerLostRule requeues it), so the first one dispatches once more on the same
		// scratch worktree with a fresh run token (2026-12-03: two of ten streams lost).
		for (let attempt = 1; ; attempt++) {
			const runToken = deps.runTokens.issue({
				project: project.name,
				taskId,
				canary: true,
			});
			secrets.push(runToken);
			let handle: RunHandle;
			let run: RunResult | null;
			try {
				handle = await (deps.startRun ?? startRun)({
					cwd: wt,
					prompt: "",
					sessionDir: project.store.sessionsDir,
					resumeId: null,
					extensionPath: null,
					board: { ...deps.board, project: project.name, taskId, runToken },
					project: project.name,
					logPath: join(dir, "run.log"),
					dataRoot: dir,
					worker: { urls: [worker.url], token: deps.workerToken },
					canary: true,
					memoryConfigPath: null,
					commitIdentity: deps.commitIdentity(),
					secrets: [deps.board.token, runToken],
				});
				// A hung turn must not hold the single-flight controller busy forever.
				const limit = Promise.withResolvers<null>();
				const timer = setTimeout(() => limit.resolve(null), limitMs);
				try {
					run = await Promise.race([handle.done, limit.promise]);
				} finally {
					clearTimeout(timer);
				}
			} catch (err) {
				return result("dispatch", errmsg(err));
			}
			if (run === null) {
				const text = `the canary turn ran longer than ${limitMs / 1000} s`;
				try {
					await handle.kill();
				} catch (err) {
					return result("timeout", `${text}; the kill failed: ${errmsg(err)}`);
				}
				return result("timeout", text);
			}
			const failed = parseCanaryFailure(run.stderrTail);
			if (failed !== null) return result(failed.step, failed.error);
			if (run.workerLost !== true) {
				if (run.exitCode !== 0)
					return result(
						"dispatch",
						deathLine(run.stderrTail) ?? `the run exited with ${run.exitCode}`,
					);
				return result(null);
			}
			if (attempt === 2) {
				// The second lost stream names the stream-loss reason from the stderr tail
				// (workers.ts consumeRun), never the bare fixed text, so the next incident
				// shows its cause. A retry whose connect fails carries the same duty: its
				// "worker dispatch failed" line (runner.ts startWorkerRun) names the dead
				// port.
				const reason = /worker (?:connection lost|dispatch failed).*$/m.exec(
					run.stderrTail,
				)?.[0];
				return result(
					"dispatch",
					reason === undefined
						? "the worker stream ended without a result"
						: `the worker stream ended without a result: ${reason.trim()}`,
				);
			}
		}
	} finally {
		if (added) {
			const rmWt = await git(
				["worktree", "remove", "--force", wt],
				project.path,
			);
			if (rmWt.code !== 0)
				console.error(
					`canary: git worktree remove ${wt} failed: ${redact(rmWt.stderr.trim(), secrets)}`,
				);
		}
		if (dir !== null) await rm(dir, { recursive: true, force: true });
	}
}

export interface CanaryController {
	/** The classic pool workers a run targets when the caller names none. */
	readonly workers: readonly CanaryWorker[];
	/** Starts a run in the background; `busy` while another run runs. `started`
	 *  carries the run's `runId`, so the caller can bind the finished report to
	 *  its start call. */
	start(
		source: CanarySource,
		workerIds?: readonly string[],
	): { status: "started"; runId: string } | { status: "busy" };
	view(): CanaryView;
	/** Resolves when the current run (if any) has settled; tests await it. */
	settled(): Promise<void>;
}

/**
 * The single-flight canary run. Each finished run replaces `last` and rewrites the notice
 * record in `recordDir()`: a failed run writes it (the earlier record's `since` stays), a
 * passing run removes it.
 */
export function canaryController(
	deps: CanaryDeps & {
		workers: readonly CanaryWorker[];
		recordDir: () => string;
	},
): CanaryController {
	let running: Promise<void> | null = null;
	// The last report from an earlier server life (docs/specs/post-roll-canary.md):
	// the 2026-12-03 restart lost the in-memory report and only the failure records
	// kept it.
	let lastRecord: string | null = null;
	try {
		lastRecord = readFileSync(
			join(deps.recordDir(), CANARY_LAST_RECORD),
			"utf8",
		);
	} catch {
		// No record yet (a fresh board home), or an unreadable one.
	}
	let last = canaryLastFromRecord(lastRecord);
	const run = async (
		source: CanarySource,
		workers: readonly CanaryWorker[],
		runId: string,
	): Promise<void> => {
		const startedAt = Date.now();
		const results = await runCanaries(deps, workers);
		last = {
			runId,
			source,
			startedAt,
			finishedAt: Date.now(),
			ok: results.every((r) => r.ok),
			results,
		};
		// Plain write before the notice record: the report's errors are already
		// redacted, so the record never holds secrets.
		writeFileSync(
			join(deps.recordDir(), CANARY_LAST_RECORD),
			JSON.stringify(last),
		);
		writeRecord(join(deps.recordDir(), CANARY_RECORD), last);
	};
	return {
		workers: deps.workers,
		start(source, workerIds) {
			if (running !== null) return { status: "busy" };
			const workers =
				workerIds === undefined
					? deps.workers
					: deps.workers.filter((w) => workerIds.includes(w.id));
			// The report carries this id, so the update script can bind the
			// finished report to this start call (docs/specs/post-roll-canary.md).
			const runId = randomBytes(8).toString("hex");
			running = run(source, workers, runId)
				.catch((err) => console.error(`canary run failed: ${errmsg(err)}`))
				.finally(() => {
					running = null;
				});
			return { status: "started", runId };
		},
		view: () => ({ running: running !== null, last }),
		settled: async () => {
			await running;
		},
	};
}

function writeRecord(path: string, report: CanaryReport): void {
	const failures = report.results
		.filter((r) => !r.ok)
		.slice(0, RECORD_FAILURES_MAX)
		.map(({ project, worker, step, error }) => ({
			project,
			worker,
			step,
			error,
		}));
	if (failures.length === 0) {
		rmSync(path, { force: true });
		return;
	}
	let since = report.finishedAt;
	try {
		const prev = JSON.parse(readFileSync(path, "utf8")) as { since?: unknown };
		if (typeof prev.since === "number" && Number.isInteger(prev.since))
			since = prev.since;
	} catch {
		// No earlier record (or an unreadable one): this run starts the notice.
	}
	writeFileSync(
		path,
		JSON.stringify({ since, source: report.source, failures }),
	);
}

const cleanText = (v: unknown, max: number): v is string =>
	typeof v === "string" && v.length <= max && !/[\p{Cc}]/u.test(v);

/**
 * The last report, loaded from the `canary-last` record at construction (a restart).
 * All-or-nothing like canaryWarnings: any parse, shape, length or control-character
 * failure shows no last report. The rebuild also drops fields the board never wrote.
 */
export function canaryLastFromRecord(raw: string | null): CanaryReport | null {
	if (raw === null || raw.length > 100_000) return null;
	let report: unknown;
	try {
		report = JSON.parse(raw);
	} catch {
		return null;
	}
	if (report === null || typeof report !== "object") return null;
	const { source, startedAt, finishedAt, ok, results, runId } =
		report as Record<string, unknown>;
	if (
		(source !== "manual" && source !== "roll") ||
		typeof startedAt !== "number" ||
		!Number.isInteger(startedAt) ||
		startedAt <= 0 ||
		typeof finishedAt !== "number" ||
		!Number.isInteger(finishedAt) ||
		finishedAt <= 0 ||
		typeof ok !== "boolean" ||
		// Absent runId: a record written before OTTR-1411, still valid. Present
		// runId must be clean, like every other field.
		(runId !== undefined && !cleanText(runId, 64)) ||
		!Array.isArray(results) ||
		results.length > 200
	)
		return null;
	const clean: CanaryResult[] = [];
	for (const r of results) {
		if (r === null || typeof r !== "object") return null;
		const {
			project,
			worker,
			ok: resultOk,
			step,
			error,
			ms,
		} = r as Record<string, unknown>;
		if (
			!cleanText(project, 200) ||
			!cleanText(worker, 200) ||
			typeof resultOk !== "boolean" ||
			(step !== null && !cleanText(step, 200)) ||
			(error !== null && !cleanText(error, ERROR_MAX)) ||
			typeof ms !== "number" ||
			!Number.isInteger(ms) ||
			ms < 0
		)
			return null;
		clean.push({ project, worker, ok: resultOk, step, error, ms });
	}
	// The rebuild drops fields the board never wrote, so runId lands only when
	// the record carried one.
	return {
		...(runId === undefined ? {} : { runId }),
		source,
		startedAt,
		finishedAt,
		ok,
		results: clean,
	};
}

/**
 * The state frame warnings of the `canary-failed` record: one line per failure (at most
 * five). Like seedFailedView, any parse, shape, length or control-character failure shows
 * no notice.
 */
export function canaryWarnings(raw: string | null): string[] {
	if (raw === null || raw.length > 20_000) return [];
	let record: unknown;
	try {
		record = JSON.parse(raw);
	} catch {
		return [];
	}
	if (record === null || typeof record !== "object") return [];
	const { since, source, failures } = record as Record<string, unknown>;
	if (
		typeof since !== "number" ||
		!Number.isInteger(since) ||
		since <= 0 ||
		(source !== "manual" && source !== "roll") ||
		!Array.isArray(failures) ||
		failures.length === 0 ||
		failures.length > RECORD_FAILURES_MAX
	)
		return [];
	const lines: string[] = [];
	for (const f of failures) {
		if (f === null || typeof f !== "object") return [];
		const { project, worker, step, error } = f as Record<string, unknown>;
		if (
			!cleanText(project, 200) ||
			!cleanText(worker, 200) ||
			!cleanText(step, 200) ||
			!cleanText(error, ERROR_MAX)
		)
			return [];
		lines.push(
			`Canary turn failed for ${project} on ${worker} at step ${step}: ${error}`,
		);
	}
	return lines.slice(0, WARNING_LINES_MAX);
}

/**
 * The state frame warning of the update script's `canary-rollback` record: why the update
 * rolled the workers back and how far the rollback got. It stands alone, so a rollback
 * the board's canary record does not explain (a failed start, an unreadable state, a
 * canary past its limit, a refused hold renewal, a roll stopped before its canary) still
 * shows. A record that fails to sanitize shows no notice.
 */
export function rollbackWarnings(raw: string | null): string[] {
	if (raw === null || raw.length > 4_000) return [];
	let record: unknown;
	try {
		record = JSON.parse(raw);
	} catch {
		return [];
	}
	if (record === null || typeof record !== "object") return [];
	const { state, why, text } = record as Record<string, unknown>;
	if (!cleanText(why, ERROR_MAX) || why === "" || !cleanText(text, ERROR_MAX))
		return [];
	if (state === "running")
		return [
			`The update rolls the workers back to the previous image now: ${why}`,
		];
	if (state === "done")
		return [`The update rolled the workers back to the previous image: ${why}`];
	if (state === "failed")
		return [
			`The update could not roll the workers back to the previous image: ${text} (rollback reason: ${why})`,
		];
	return [];
}

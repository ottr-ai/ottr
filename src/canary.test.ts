import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "bun";
import { type App, createApp, type Entry } from "./app.ts";
import {
	CANARY_LAST_RECORD,
	CANARY_RECORD,
	CANARY_ROLLBACK_RECORD,
	type CanaryProject,
	canaryController,
	canaryWarnings,
	rollbackWarnings,
	runCanaries,
	type StartRun,
} from "./canary.ts";
import { fixtureGitEnv } from "./gitRepoEnv.ts";
import { GlobalStore } from "./globalStore.ts";
import type { RunHandle } from "./runner.ts";
import { RunTokens } from "./runTokens.ts";
import { ProjectStore } from "./store.ts";
import type { CanaryReport, CanaryView, RunResult } from "./types.ts";

const root = mkdtempSync(join(tmpdir(), "ottr-canary-"));
const WORKER_TOKEN = "worker-token-canary-7f3e";
const BOARD = { url: "http://127.0.0.1:0", token: "board-token-canary-91ab" };
const WORKER = { id: "worker-a", url: "http://worker-a:8787" };
/** A canary-rollback record as the update script writes it. */
const rollbackRecord = (state: string, why: string, text = "") =>
	JSON.stringify({ since: 1, state, why, text });

const gitFixture = (args: string[], cwd: string): string =>
	execFileSync("git", args, { cwd, env: fixtureGitEnv() }).toString().trim();

let repoSeq = 0;
/** A git repo with one commit, as a canary project. */
function gitProject(name = `p${++repoSeq}`): CanaryProject {
	const path = join(root, `repo-${repoSeq}-${name}`);
	mkdirSync(path, { recursive: true });
	gitFixture(["init", "-q", "-b", "main"], path);
	gitFixture(
		[
			"-c",
			"user.email=t@t",
			"-c",
			"user.name=t",
			"commit",
			"-q",
			"--allow-empty",
			"-m",
			"base",
		],
		path,
	);
	return {
		name,
		path,
		store: {
			worktreesDir: join(path, ".worktrees"),
			sessionsDir: join(path, ".sessions"),
		},
	};
}

function runResult(patch: Partial<RunResult>): RunResult {
	return {
		exitCode: 0,
		sessionId: null,
		model: null,
		outcome: null,
		asked: null,
		proposed: null,
		recorded: [],
		approvalRefused: false,
		sawTerminalEnd: false,
		finalText: "",
		killed: false,
		stderrTail: "",
		...patch,
	};
}

/** A startRun stand-in that answers `answer(options)` as the run result. */
function fakeStart(
	answer: (o: Parameters<StartRun>[0]) => RunResult | Promise<RunResult>,
): StartRun {
	return async (o) =>
		({
			pid: null,
			done: Promise.resolve().then(() => answer(o)),
			kill: async () => {},
		}) satisfies RunHandle;
}

const FAIL_FORK = runResult({
	exitCode: 1,
	stderrTail: "some noise\ncanary-fail fork: spawn EAGAIN\n",
});

function deps(start: StartRun, projects: CanaryProject[]) {
	return {
		projects: () => projects,
		workerToken: WORKER_TOKEN,
		board: BOARD,
		runTokens: new RunTokens(),
		commitIdentity: () => null,
		startRun: start,
	};
}

describe("runCanaries", () => {
	test("dispatches through a scratch worktree and maps the canary-fail line to its step", async () => {
		const project = gitProject();
		const seen: Parameters<StartRun>[0][] = [];
		const d = deps(
			fakeStart((o) => {
				seen.push(o);
				// The scratch worktree and the temp dir exist while the turn runs.
				expect(gitFixture(["rev-parse", "--is-inside-work-tree"], o.cwd)).toBe(
					"true",
				);
				expect(existsSync(o.dataRoot)).toBe(true);
				return FAIL_FORK;
			}),
			[project],
		);
		const [r, ...rest] = await runCanaries(d, [WORKER]);
		expect(rest).toEqual([]);
		expect(r).toMatchObject({
			project: project.name,
			worker: "worker-a",
			ok: false,
			step: "fork",
			error: "spawn EAGAIN",
		});
		const o = seen[0];
		if (o === undefined) throw new Error("startRun never ran");
		expect(o.canary).toBe(true);
		expect(o.prompt).toBe("");
		expect(o.worker).toEqual({ urls: [WORKER.url], token: WORKER_TOKEN });
		expect(o.cwd.startsWith(project.store.worktreesDir)).toBe(true);
		expect(o.sessionDir).toBe(project.store.sessionsDir);
		// The run token binds the canary grant to the project and the canary task id.
		expect(d.runTokens.check(o.board?.runToken)).toEqual({
			project: project.name,
			taskId: o.board?.taskId ?? "",
			canary: true,
		});
		expect(o.board?.taskId).toMatch(/^canary-[0-9a-f]+$/);
		// The board removes the scratch worktree and the temp dir after the turn.
		expect(existsSync(o.cwd)).toBe(false);
		expect(existsSync(o.dataRoot)).toBe(false);
		expect(
			gitFixture(["worktree", "list"], project.path).split("\n"),
		).toHaveLength(1);
	});

	test("a pass, a lost worker, a thrown dispatch and a missing repo map to ok, dispatch and prepare", async () => {
		const project = gitProject();
		const notGit = {
			...project,
			name: "not-git",
			path: join(root, "no-repo"),
		};
		mkdirSync(notGit.path, { recursive: true });
		const pass = await runCanaries(
			deps(
				fakeStart(() => runResult({ stderrTail: "canary-step store ok\n" })),
				[project],
			),
			[WORKER],
		);
		expect(pass[0]).toMatchObject({ ok: true, step: null, error: null });
		const lost = await runCanaries(
			deps(
				fakeStart(() => runResult({ exitCode: null, workerLost: true })),
				[project],
			),
			[WORKER],
		);
		expect(lost[0]).toMatchObject({ ok: false, step: "dispatch" });
		const thrown = await runCanaries(
			deps(async () => {
				throw new Error(`connect refused with ${WORKER_TOKEN}`);
			}, [project]),
			[WORKER],
		);
		expect(thrown[0]?.step).toBe("dispatch");
		expect(thrown[0]?.error).toContain("connect refused");
		expect(thrown[0]?.error).not.toContain(WORKER_TOKEN);
		const prepare = await runCanaries(
			deps(
				fakeStart(() => runResult({})),
				[notGit],
			),
			[WORKER],
		);
		expect(prepare[0]).toMatchObject({
			project: "not-git",
			ok: false,
			step: "prepare",
		});
		expect(
			gitFixture(["worktree", "list"], project.path).split("\n"),
		).toHaveLength(1);
	});

	test("a hung turn is killed at the time limit and fails at step timeout", async () => {
		const project = gitProject();
		const killed = Promise.withResolvers<RunResult>();
		let kills = 0;
		const hung: StartRun = async () => ({
			pid: null,
			// done settles only after the kill, like a real worker stream.
			done: killed.promise,
			kill: async () => {
				kills++;
				killed.resolve(runResult({ exitCode: null, killed: true }));
			},
		});
		// A real 20 ms limit: the race is against the platform timer inside runCanaries,
		// and the turn's git worktree I/O keeps fake timers from driving it.
		const [r] = await runCanaries(
			{ ...deps(hung, [project]), turnLimitMs: 20 },
			[WORKER],
		);
		expect(kills).toBe(1);
		expect(r).toMatchObject({
			ok: false,
			step: "timeout",
			error: "the canary turn ran longer than 0.02 s",
		});
		expect(
			gitFixture(["worktree", "list"], project.path).split("\n"),
		).toHaveLength(1);
	});

	test("a lost worker stream dispatches once more and passes", async () => {
		const project = gitProject();
		const seen: Parameters<StartRun>[0][] = [];
		let calls = 0;
		const lost = runResult({
			exitCode: null,
			workerLost: true,
			stderrTail: "canary-step store ok\nworker connection lost: idle timeout",
		});
		const [r] = await runCanaries(
			deps(
				fakeStart((o) => {
					calls++;
					seen.push(o);
					return calls === 1 ? lost : runResult({});
				}),
				[project],
			),
			[WORKER],
		);
		expect(r).toMatchObject({ ok: true, step: null, error: null });
		expect(calls).toBe(2);
		// The retry reuses the scratch worktree: both attempts dispatch to the same cwd.
		expect(seen[0]?.cwd).toBe(seen[1]?.cwd);
		// Each attempt carries a fresh run token; the lost stream's token is not reused.
		expect(seen[0]?.board?.runToken).not.toBe(seen[1]?.board?.runToken);
		expect(
			gitFixture(["worktree", "list"], project.path).split("\n"),
		).toHaveLength(1);
	});

	test("two lost streams fail at dispatch and name the reason", async () => {
		const project = gitProject();
		let calls = 0;
		const lost = runResult({
			exitCode: null,
			workerLost: true,
			stderrTail: "canary-step store ok\nworker connection lost: idle timeout",
		});
		const [r] = await runCanaries(
			deps(
				fakeStart(() => {
					calls++;
					return lost;
				}),
				[project],
			),
			[WORKER],
		);
		expect(r).toMatchObject({ ok: false, step: "dispatch" });
		expect(r?.error).toContain("worker connection lost: idle timeout");
		// Two attempts, no third.
		expect(calls).toBe(2);
		expect(
			gitFixture(["worktree", "list"], project.path).split("\n"),
		).toHaveLength(1);
	});

	test("the timeout path does not retry", async () => {
		const project = gitProject();
		let calls = 0;
		const never = Promise.withResolvers<RunResult>();
		const hung: StartRun = async () => {
			calls++;
			return { pid: null, done: never.promise, kill: async () => {} };
		};
		const [r] = await runCanaries(
			{ ...deps(hung, [project]), turnLimitMs: 20 },
			[WORKER],
		);
		expect(r).toMatchObject({ ok: false, step: "timeout" });
		expect(calls).toBe(1);
		expect(
			gitFixture(["worktree", "list"], project.path).split("\n"),
		).toHaveLength(1);
	});
});

describe("canary controller", () => {
	test("two overlapping starts run exactly one canary run", async () => {
		const gate = Promise.withResolvers<void>();
		const project = gitProject();
		const c = canaryController({
			...deps(
				fakeStart(async () => {
					await gate.promise;
					return runResult({});
				}),
				[project],
			),
			workers: [WORKER],
			recordDir: () => mkdtempSync(join(root, "rec-")),
		});
		const answers = [c.start("manual"), c.start("manual")];
		expect(answers.sort()).toEqual(["busy", "started"]);
		expect(c.view()).toEqual({ running: true, last: null });
		gate.resolve();
		await c.settled();
		expect(c.view().running).toBe(false);
		expect(c.view().last).toMatchObject({ source: "manual", ok: true });
		expect(c.view().last?.results).toHaveLength(1);
	});

	test("a failed run writes the notice record and a passing run removes it", async () => {
		const project = gitProject();
		const dir = mkdtempSync(join(root, "rec-"));
		const record = join(dir, CANARY_RECORD);
		let answer = FAIL_FORK;
		const c = canaryController({
			...deps(
				fakeStart(() => answer),
				[project],
			),
			workers: [WORKER],
			recordDir: () => dir,
		});
		// The rollback record is the update script's own: a canary result of the board
		// never removes it, so a rollback for another reason keeps its notice.
		const rollback = join(dir, CANARY_ROLLBACK_RECORD);
		writeFileSync(rollback, rollbackRecord("running", "the canary failed"));
		expect(c.start("roll")).toBe("started");
		await c.settled();
		expect(c.view().last?.ok).toBe(false);
		expect(existsSync(rollback)).toBe(true);
		const first = JSON.parse(readFileSync(record, "utf8")) as { since: number };
		expect(canaryWarnings(readFileSync(record, "utf8"))).toEqual([
			`Canary turn failed for ${project.name} on worker-a at step fork: spawn EAGAIN`,
		]);
		// A second failure keeps the first record's since.
		expect(c.start("manual")).toBe("started");
		await c.settled();
		const second = JSON.parse(readFileSync(record, "utf8")) as {
			since: number;
			source: string;
		};
		expect(second.since).toBe(first.since);
		expect(second.source).toBe("manual");
		answer = runResult({});
		expect(c.start("manual")).toBe("started");
		await c.settled();
		expect(c.view().last?.ok).toBe(true);
		expect(existsSync(record)).toBe(false);
		expect(existsSync(rollback)).toBe(true);
	});

	test("a failed run writes canary-last and a restarted controller serves it", async () => {
		const project = gitProject();
		const dir = mkdtempSync(join(root, "rec-last-"));
		const record = join(dir, CANARY_LAST_RECORD);
		const c = canaryController({
			...deps(
				fakeStart(() => FAIL_FORK),
				[project],
			),
			workers: [WORKER],
			recordDir: () => dir,
		});
		expect(c.start("roll")).toBe("started");
		await c.settled();
		expect(existsSync(record)).toBe(true);
		const written = JSON.parse(readFileSync(record, "utf8")) as CanaryReport;
		expect(written).toEqual({
			source: "roll",
			startedAt: expect.any(Number),
			finishedAt: expect.any(Number),
			ok: false,
			results: [
				{
					project: project.name,
					worker: "worker-a",
					ok: false,
					step: "fork",
					error: "spawn EAGAIN",
					ms: expect.any(Number),
				},
			],
		});
		// A new controller over the same record dir is a restart: it serves the record.
		const restarted = canaryController({
			...deps(
				fakeStart(() => FAIL_FORK),
				[project],
			),
			workers: [WORKER],
			recordDir: () => dir,
		});
		expect(restarted.view()).toEqual({ running: false, last: written });
		await restarted.settled();
		rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
	});

	test("a passing run overwrites canary-last", async () => {
		const project = gitProject();
		const dir = mkdtempSync(join(root, "rec-pass-"));
		const record = join(dir, CANARY_LAST_RECORD);
		let answer = FAIL_FORK;
		const c = canaryController({
			...deps(
				fakeStart(() => answer),
				[project],
			),
			workers: [WORKER],
			recordDir: () => dir,
		});
		expect(c.start("manual")).toBe("started");
		await c.settled();
		expect((JSON.parse(readFileSync(record, "utf8")) as CanaryReport).ok).toBe(
			false,
		);
		answer = runResult({});
		expect(c.start("manual")).toBe("started");
		await c.settled();
		const written = JSON.parse(readFileSync(record, "utf8")) as CanaryReport;
		expect(written.ok).toBe(true);
		const restarted = canaryController({
			...deps(
				fakeStart(() => answer),
				[project],
			),
			workers: [WORKER],
			recordDir: () => dir,
		});
		expect(restarted.view()).toEqual({ running: false, last: written });
		await restarted.settled();
		rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
	});

	test("a canary-last record that fails to sanitize shows no last report", () => {
		const project = gitProject();
		const corrupt = [
			"not json",
			JSON.stringify({
				source: "roll",
				startedAt: 1,
				finishedAt: 2,
				ok: false,
				results: [
					{
						project: project.name,
						worker: "worker-a",
						ok: false,
						step: "store",
						error: "bad\u001b[31m",
						ms: 1,
					},
				],
			}),
		];
		for (const raw of corrupt) {
			const dir = mkdtempSync(join(root, "rec-bad-"));
			writeFileSync(join(dir, CANARY_LAST_RECORD), raw);
			const c = canaryController({
				...deps(
					fakeStart(() => FAIL_FORK),
					[project],
				),
				workers: [WORKER],
				recordDir: () => dir,
			});
			expect(c.view()).toEqual({ running: false, last: null });
			rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
		}
	});
});

describe("rollbackWarnings", () => {
	test("each rollback state names its reason, also with no canary record", () => {
		const why = "the canary state cannot be read: HTTP 502";
		expect(rollbackWarnings(rollbackRecord("running", why))).toEqual([
			`The update rolls the workers back to the previous image now: ${why}`,
		]);
		expect(rollbackWarnings(rollbackRecord("done", why))).toEqual([
			`The update rolled the workers back to the previous image: ${why}`,
		]);
		expect(
			rollbackWarnings(
				rollbackRecord("failed", why, "image tag failed: no such image"),
			),
		).toEqual([
			`The update could not roll the workers back to the previous image: image tag failed: no such image (rollback reason: ${why})`,
		]);
	});

	test("a record that fails to sanitize shows no notice", () => {
		expect(rollbackWarnings(null)).toEqual([]);
		expect(rollbackWarnings("not json")).toEqual([]);
		expect(rollbackWarnings(rollbackRecord("other", "x"))).toEqual([]);
		expect(rollbackWarnings(rollbackRecord("done", ""))).toEqual([]);
		expect(rollbackWarnings(rollbackRecord("done", "bad\u001b[31m"))).toEqual(
			[],
		);
		expect(rollbackWarnings(rollbackRecord("done", "x".repeat(501)))).toEqual(
			[],
		);
		expect(rollbackWarnings(rollbackRecord("failed", "x", "one\ntwo"))).toEqual(
			[],
		);
		// The old `{ ok }` shape is no record of this script.
		expect(rollbackWarnings(JSON.stringify({ ok: true, text: "" }))).toEqual(
			[],
		);
	});
});

describe("canaryWarnings", () => {
	const failure = (error: string) => ({
		project: "ottr",
		worker: "worker-a",
		step: "store",
		error,
	});
	const raw = (r: unknown) => JSON.stringify(r);

	test("a record with a control character shows no notice", () => {
		expect(
			canaryWarnings(
				raw({
					since: 1,
					source: "manual",
					failures: [failure("bad\u001b[31m")],
				}),
			),
		).toEqual([]);
		expect(
			canaryWarnings(
				raw({ since: 1, source: "manual", failures: [failure("one\ntwo")] }),
			),
		).toEqual([]);
	});

	test("bad shapes show no notice, and at most five failure lines show", () => {
		expect(canaryWarnings(null)).toEqual([]);
		expect(canaryWarnings("not json")).toEqual([]);
		expect(canaryWarnings(raw([failure("x")]))).toEqual([]);
		expect(
			canaryWarnings(
				raw({ since: 1, source: "other", failures: [failure("x")] }),
			),
		).toEqual([]);
		expect(
			canaryWarnings(
				raw({
					since: 1,
					source: "manual",
					failures: [failure("x".repeat(501))],
				}),
			),
		).toEqual([]);
		const many = Array.from({ length: 7 }, (_, i) => failure(`e${i}`));
		const lines = canaryWarnings(
			raw({ since: 1, source: "roll", failures: many }),
		);
		expect(lines).toHaveLength(5);
		expect(lines[4]).toBe(
			"Canary turn failed for ottr on worker-a at step store: e4",
		);
	});
});

// --- The board routes: POST/GET /api/canary, the state frame and the sync gate's canary
// branch, on a real createApp with a fake canary startRun. ---
describe("canary routes", async () => {
	const boardHome = join(root, "board", "home");
	mkdirSync(boardHome, { recursive: true });
	const prevHome = process.env.OTTR_BOARD_OMP_HOME;
	process.env.OTTR_BOARD_OMP_HOME = boardHome;
	const gstore = await GlobalStore.open(join(root, "g"));
	const projects = new Map<string, Entry>();
	const stores: ProjectStore[] = [];
	// The sync gate route answers only for SYNC_GATE_PROJECT (src/syncGate.ts).
	for (const name of ["agent-data"]) {
		const { path } = gitProject(name);
		const store = await ProjectStore.open(path);
		stores.push(store);
		projects.set(name, {
			path,
			name,
			store,
			target: null,
			gitless: false,
			github: null,
			protectedTarget: false,
			remote: null,
			dirty: false,
			mainUnpushed: false,
			mainBranch: null,
			latestRelease: null,
			latestImage: null,
			archReview: null,
		});
	}
	let gate = Promise.withResolvers<void>();
	let answer = runResult({});
	const runTokens = new RunTokens();
	const app: App = await createApp({
		gstore,
		defaultDir: root,
		projects,
		cancel: async () => ({ removed: true }),
		stopTurn: async () => ({ ok: true }),
		finishKept: async () => ({ ok: true }),
		claimedPids: () => new Set<number>(),
		schedule: () => {},
		serverVersion: "test",
		port: 0,
		publicHosts: [],
		shared: {
			maxTotalRuns: 3,
			reviewCheck: true,
			workCheck: true,
			idleReviews: true,
			trendingScan: true,
			commitIdentity: null,
			removedPaths: [],
			projectPaths: [],
			projectOrder: [],
			envValues: {},
			envPlain: {},
		},
		serverRef: { current: undefined },
		board: BOARD,
		runTokens,
		workerTarget: { urls: [WORKER.url], token: WORKER_TOKEN },
		runners: [WORKER, { id: "local", url: null }],
		canaryStartRun: fakeStart(async () => {
			await gate.promise;
			return answer;
		}),
	});
	const srv: Server<undefined> = Bun.serve({ port: 0, ...app.serveOptions });
	app.serverRef.current = srv;

	afterAll(async () => {
		srv.stop(true);
		await app.close();
		for (const s of stores) await s.close();
		await gstore.close();
		if (prevHome === undefined) delete process.env.OTTR_BOARD_OMP_HOME;
		else process.env.OTTR_BOARD_OMP_HOME = prevHome;
		rmSync(root, { recursive: true, force: true, maxRetries: 5 });
	});

	const call = (
		path: string,
		body?: unknown,
		headers: Record<string, string> = {},
	) =>
		fetch(new URL(path, srv.url), {
			method: body === undefined ? "GET" : "POST",
			headers: {
				"content-type": "application/json",
				// deps.port is 0: api() matches Host and Origin on it.
				Host: "127.0.0.1:0",
				Origin: "http://127.0.0.1:0",
				...headers,
			},
			body: body === undefined ? undefined : JSON.stringify(body),
		});
	const view = async (): Promise<CanaryView> =>
		(await (await call("/api/canary")).json()) as CanaryView;
	// Polls over real HTTP round trips (no timer): the route exposes no settle signal.
	const untilIdle = async (): Promise<CanaryView> => {
		for (let i = 0; i < 5000; i++) {
			const v = await view();
			if (!v.running) return v;
		}
		throw new Error("the canary run never ended");
	};

	test("bad bodies answer 400", async () => {
		for (const body of [
			{ workers: ["local"] },
			{ workers: ["worker-zz"] },
			{ workers: [] },
			{ workers: "worker-a" },
			{ source: "cron" },
		])
			expect((await call("/api/canary", body)).status).toBe(400);
	});

	test("two overlapping POSTs start exactly one run; a failure shows in the state frame until a pass", async () => {
		answer = FAIL_FORK;
		const statuses = (
			await Promise.all([
				call("/api/canary", { workers: ["worker-a"], source: "roll" }),
				call("/api/canary", { source: "roll" }),
			])
		).map((r) => r.status);
		expect(statuses.sort()).toEqual([202, 409]);
		expect((await view()).running).toBe(true);
		gate.resolve();
		const failed = await untilIdle();
		expect(failed.last).toMatchObject({ source: "roll", ok: false });
		const state = (await (await call("/api/state")).json()) as {
			canary: CanaryView;
			warnings: string[];
		};
		expect(state.canary.last?.ok).toBe(false);
		expect(state.warnings).toContain(
			"Canary turn failed for agent-data on worker-a at step fork: spawn EAGAIN",
		);
		expect(existsSync(join(root, "board", CANARY_RECORD))).toBe(true);
		// A rollback whose reason the board's canary record does not show (here a
		// state read that failed on the update side) still shows from the script's own
		// record.
		writeFileSync(
			join(root, "board", CANARY_ROLLBACK_RECORD),
			rollbackRecord("done", "the canary state cannot be read: HTTP 502"),
		);
		// File-driven state republishes on the 5 s sweep in production; here a refused
		// POST (400, a mutation through the route wall) opens the same rebuild gate.
		expect((await call("/api/canary", { source: "bad" })).status).toBe(400);
		const rolledBack = (await (await call("/api/state")).json()) as {
			warnings: string[];
		};
		expect(rolledBack.warnings).toContain(
			"The update rolled the workers back to the previous image: the canary state cannot be read: HTTP 502",
		);

		answer = runResult({});
		gate = Promise.withResolvers<void>();
		expect((await call("/api/canary", {})).status).toBe(202);
		gate.resolve();
		expect((await untilIdle()).last?.ok).toBe(true);
		expect(existsSync(join(root, "board", CANARY_RECORD))).toBe(false);
		// The board's passing run leaves the script's rollback notice in place.
		expect((await call("/api/canary", { source: "bad" })).status).toBe(400);
		const after = (await (await call("/api/state")).json()) as {
			warnings: string[];
		};
		expect(after.warnings).toContain(
			"The update rolled the workers back to the previous image: the canary state cannot be read: HTTP 502",
		);
	});

	test("the sync gate answers a canary grant with {canary:true} and runs no gate", async () => {
		const gate = "/api/projects/agent-data/sync-gate";
		const canaryToken = runTokens.issue({
			project: "agent-data",
			taskId: "canary-0a1b",
			canary: true,
		});
		const res = await call(gate, {}, { "x-run-token": canaryToken });
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ canary: true });
		// The same grant without the canary flag takes the gate path: no such card.
		const plain = runTokens.issue({
			project: "agent-data",
			taskId: "canary-0a1b",
		});
		expect((await call(gate, {}, { "x-run-token": plain })).status).toBe(403);
	});
});

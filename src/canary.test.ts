import { Database } from "bun:sqlite";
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
	canaryLastFromRecord,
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
import { serveWorker } from "./workers.ts";

// The real-transport tests reach the canary script's commit step, which loads the
// installed omp: skip where omp is absent, like canaryTurn.test.ts.
const hasOmp = Bun.which("omp") !== null;
const ompTest = hasOmp ? test : test.skip;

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

function deps(start: StartRun | undefined, projects: CanaryProject[]) {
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

	test("a turn-planted smudge filter does not run during the canary prepare", async () => {
		const project = gitProject();
		// A committed file the planted attributes name: an empty tree has nothing
		// to smudge, so the plant could not prove anything.
		writeFileSync(join(project.path, "probe.txt"), "probe-content");
		gitFixture(["add", "probe.txt"], project.path);
		gitFixture(
			[
				"-c",
				"user.email=t@t",
				"-c",
				"user.name=t",
				"commit",
				"-q",
				"-m",
				"probe",
			],
			project.path,
		);
		const head = gitFixture(["rev-parse", "HEAD"], project.path);
		const marker = join(root, `smudge-probe-${++repoSeq}`);
		// OTTR-994 makes the whole main .git turn-writable: the filter and the
		// attribute naming it sit where a work turn can plant them.
		const cfgPath = join(project.path, ".git", "config");
		writeFileSync(
			cfgPath,
			`${readFileSync(cfgPath, "utf8")}\n[filter "ottr-smudge-probe"]\n\tsmudge = touch ${marker}\n`,
		);
		writeFileSync(
			join(project.path, ".git", "info", "attributes"),
			"probe.txt filter=ottr-smudge-probe\n",
		);
		const seen: string[] = [];
		const landed: string[] = [];
		const [r] = await runCanaries(
			deps(
				fakeStart((o) => {
					seen.push(o.cwd);
					landed.push(readFileSync(join(o.cwd, "probe.txt"), "utf8"));
					return runResult({});
				}),
				[project],
			),
			[WORKER],
		);
		// The board's uid must never run the planted smudge: no marker file.
		expect(existsSync(marker)).toBe(false);
		expect(r).toMatchObject({ ok: true, step: null, error: null });
		// The normal prepare still lands the tree at HEAD, and the turn runs there.
		const turnCwd = seen[0];
		if (turnCwd === undefined) throw new Error("startRun never ran");
		expect(turnCwd.startsWith(project.store.worktreesDir)).toBe(true);
		expect(landed[0]).toBe("probe-content");
		expect(head).toMatch(/^([0-9a-f]{40}|[0-9a-f]{64})$/);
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

	test("a retry whose connect fails names the dispatch failure, never the bare text", async () => {
		const project = gitProject();
		let calls = 0;
		const [r] = await runCanaries(
			deps(
				fakeStart(() => {
					calls++;
					if (calls === 1)
						return runResult({
							exitCode: null,
							workerLost: true,
							stderrTail:
								"canary-step store ok\nworker connection lost: idle timeout",
						});
					// The second attempt never reaches the worker: runner.ts names the
					// connect failure on the stderr tail (the dead-port case of the
					// 2026-12-03 roll's first wave).
					return runResult({
						exitCode: null,
						workerLost: true,
						stderrTail:
							"worker dispatch failed: ECONNREFUSED: Unable to connect to 127.0.0.1:1",
					});
				}),
				[project],
			),
			[WORKER],
		);
		expect(r).toMatchObject({ ok: false, step: "dispatch" });
		expect(r?.error).toContain(
			"worker dispatch failed: ECONNREFUSED: Unable to connect to 127.0.0.1:1",
		);
		expect(calls).toBe(2);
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

// --- The same retry over the real transport: real startRun to serveWorker's /run
// to consumeRun. The store lock holds the turn inside its store step (a 5 s busy
// timeout), so a server stop after 300 ms lands mid-run deterministically. ---
describe("canary over the real worker transport", () => {
	let seq = 0;
	/** A turn home for the real worker (a sqlite store, the omp run dir, a git
	 *  identity) and a git repo as the canary project, like canaryTurn.test.ts. */
	function transportFixture(): {
		home: string;
		db: string;
		project: CanaryProject;
	} {
		const home = join(root, `home-${++seq}`);
		mkdirSync(join(home, ".omp", "agent"), { recursive: true });
		mkdirSync(join(home, ".omp", "run"));
		const db = join(home, ".omp", "agent", "agent.db");
		const store = new Database(db);
		store.run("PRAGMA user_version = 3");
		store.close();
		writeFileSync(
			join(home, ".gitconfig"),
			"[user]\n\tname = Canary Fixture\n\temail = canary@fixture.test\n",
		);
		return { home, db, project: gitProject(`rt${seq}`) };
	}

	/** Points the process env at the fixture (the worker spawns the canary script
	 *  from this process) and returns the restore. */
	function useFixtureHome(home: string): () => void {
		const prevHome = process.env.HOME;
		const prevXdg = process.env.XDG_CONFIG_HOME;
		process.env.HOME = home;
		delete process.env.XDG_CONFIG_HOME;
		return () => {
			if (prevHome === undefined) delete process.env.HOME;
			else process.env.HOME = prevHome;
			if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
			else process.env.XDG_CONFIG_HOME = prevXdg;
		};
	}

	ompTest(
		"a real worker that stops mid-turn fails the canary at dispatch",
		async () => {
			const fx = transportFixture();
			const restore = useFixtureHome(fx.home);
			let server: Bun.Server<never> | null = null;
			const holder = new Database(fx.db);
			let open = true;
			const release = () => {
				if (!open) return;
				holder.run("COMMIT");
				holder.close();
				open = false;
			};
			try {
				holder.run("BEGIN EXCLUSIVE");
				server = serveWorker({ port: 0, home: fx.home, token: WORKER_TOKEN });
				// Not awaited: the turn blocks inside its store step on the lock.
				// A real 300 ms wait, not fake timers: the canary runs in a separate
				// process, so no test-side clock reaches it, and the 5 s busy timeout
				// makes any stop inside the window land mid-run (canaryTurn.test.ts
				// documents the same constraint).
				const pending = runCanaries(deps(undefined, [fx.project]), [
					{ id: "worker-a", url: `http://127.0.0.1:${server.port}` },
				]);
				await Bun.sleep(300);
				// The worker dies mid-run; the board's stream ends without a result.
				server.stop(true);
				server = null;
				const [r] = await pending;
				expect(r?.ok).toBe(false);
				expect(r?.step).toBe("dispatch");
				// Attempt 2 connects to the dead port; the result names the transport
				// failure, never the bare fixed text.
				expect(r?.error).toMatch(
					/fetch failed|ECONNREFUSED|ConnectionClosed|closed/i,
				);
			} finally {
				release();
				server?.stop(true);
				restore();
			}
		},
		30_000,
	);

	ompTest(
		"a real worker stream loss dispatches once more and passes",
		async () => {
			const fx = transportFixture();
			// A deterministic port: bind it, read it, close it, then serve on it.
			const probe = Bun.serve({ port: 0, fetch: () => new Response("") });
			const port = probe.port;
			probe.stop(true);
			const restore = useFixtureHome(fx.home);
			let server: Bun.Server<never> | null = null;
			const holder = new Database(fx.db);
			let open = true;
			const release = () => {
				if (!open) return;
				holder.run("COMMIT");
				holder.close();
				open = false;
			};
			try {
				holder.run("BEGIN EXCLUSIVE");
				server = serveWorker({ port, home: fx.home, token: WORKER_TOKEN });
				// Not awaited; a real 300 ms wait (see test A: the canary is a
				// separate process, and the lock holds it mid-run for the window).
				const pending = runCanaries(deps(undefined, [fx.project]), [
					{ id: "worker-a", url: `http://127.0.0.1:${port}` },
				]);
				await Bun.sleep(300);
				// First dispatch: the worker dies mid-run (a lost stream).
				server.stop(true);
				// No await between stop and serve: the retry (attempt 2) always finds
				// the fresh worker listening on the same port, and the released lock
				// lets its store step pass.
				server = serveWorker({ port, home: fx.home, token: WORKER_TOKEN });
				release();
				const [r] = await pending;
				// Two real dispatches happened: the lost first one and a full pass.
				expect(r?.ok).toBe(true);
				expect(r?.step).toBeNull();
			} finally {
				release();
				server?.stop(true);
				restore();
			}
		},
		30_000,
	);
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
		expect(answers.map((a) => a.status).sort()).toEqual(["busy", "started"]);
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
		expect(c.start("roll").status).toBe("started");
		await c.settled();
		expect(c.view().last?.ok).toBe(false);
		expect(existsSync(rollback)).toBe(true);
		const first = JSON.parse(readFileSync(record, "utf8")) as { since: number };
		expect(canaryWarnings(readFileSync(record, "utf8"))).toEqual([
			`Canary turn failed for ${project.name} on worker-a at step fork: spawn EAGAIN`,
		]);
		// A second failure keeps the first record's since.
		expect(c.start("manual").status).toBe("started");
		await c.settled();
		const second = JSON.parse(readFileSync(record, "utf8")) as {
			since: number;
			source: string;
		};
		expect(second.since).toBe(first.since);
		expect(second.source).toBe("manual");
		answer = runResult({});
		expect(c.start("manual").status).toBe("started");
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
		expect(c.start("roll").status).toBe("started");
		await c.settled();
		expect(existsSync(record)).toBe(true);
		const written = JSON.parse(readFileSync(record, "utf8")) as CanaryReport;
		expect(written).toEqual({
			runId: expect.any(String),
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
		expect(c.start("manual").status).toBe("started");
		await c.settled();
		expect((JSON.parse(readFileSync(record, "utf8")) as CanaryReport).ok).toBe(
			false,
		);
		answer = runResult({});
		expect(c.start("manual").status).toBe("started");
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

	test("canaryLastFromRecord keeps an old record without runId and nulls a bad one", () => {
		const base: CanaryReport = {
			source: "roll",
			startedAt: 1,
			finishedAt: 2,
			ok: true,
			results: [],
		};
		// Absent runId: a record an older board wrote stays valid, without a runId.
		expect(canaryLastFromRecord(JSON.stringify(base))).toEqual(base);
		expect(
			canaryLastFromRecord(
				JSON.stringify({ ...base, runId: "0a1b2c3d4e5f6a7b" }),
			),
		).toEqual({ runId: "0a1b2c3d4e5f6a7b", ...base });
		// A control character in runId fails the sanitize like any other field.
		expect(
			canaryLastFromRecord(JSON.stringify({ ...base, runId: "bad\u001b[31m" })),
		).toBeNull();
		// So does one over the 64-character cap.
		expect(
			canaryLastFromRecord(JSON.stringify({ ...base, runId: "a".repeat(65) })),
		).toBeNull();
	});

	test("a restart during a run serves the stale pass; each run binds its own runId", async () => {
		const project = gitProject();
		const dir = mkdtempSync(join(root, "rec-run-"));
		// c1 finishes a passing manual run: canary-last holds its report.
		const c1 = canaryController({
			...deps(
				fakeStart(() => runResult({})),
				[project],
			),
			workers: [WORKER],
			recordDir: () => dir,
		});
		const first = c1.start("manual");
		if (first.status !== "started")
			throw new Error("the first run never started");
		expect(first.runId).toMatch(/^[0-9a-f]{16}$/);
		await c1.settled();
		const record = join(dir, CANARY_LAST_RECORD);
		const stale = JSON.parse(readFileSync(record, "utf8")) as CanaryReport;
		// The finished report carries the runId the start call returned.
		expect(stale).toMatchObject({ runId: first.runId, ok: true });
		// c2 starts a roll run that never ends: the board restarts mid-run.
		const gate = Promise.withResolvers<void>();
		const c2 = canaryController({
			...deps(
				fakeStart(async () => {
					await gate.promise;
					return runResult({});
				}),
				[project],
			),
			workers: [WORKER],
			recordDir: () => dir,
		});
		const second = c2.start("roll");
		if (second.status !== "started")
			throw new Error("the roll run never started");
		expect(second.runId).not.toBe(first.runId);
		expect(c2.view().running).toBe(true);
		// c3 is the restarted server: a fresh controller over the same record dir
		// serves the previous passing report with running false — the hazard the
		// runId binding removes (docs/specs/post-roll-canary.md).
		const c3 = canaryController({
			...deps(
				fakeStart(() => runResult({})),
				[project],
			),
			workers: [WORKER],
			recordDir: () => dir,
		});
		expect(c3.view()).toEqual({ running: false, last: stale });
		gate.resolve();
		await c2.settled();
		// The finished run replaces the record under its own runId.
		const finished = JSON.parse(readFileSync(record, "utf8")) as CanaryReport;
		expect(finished).toMatchObject({ runId: second.runId, source: "roll" });
		rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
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

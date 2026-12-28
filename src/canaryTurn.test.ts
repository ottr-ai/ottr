import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fc from "fast-check";
import {
	CANARY_FORKS,
	CANARY_SCRIPT,
	canaryForks,
	parseCanaryFailure,
} from "./canaryTurn.ts";
import { fixtureGitEnv } from "./gitRepoEnv.ts";
import { startRun } from "./runner.ts";
import { uidFixtureDir } from "./test/uidFixture.ts";
import { serveWorker } from "./workers.ts";

// Root ignores file modes: the mode faults run without root, the second-uid test with it.
const isRoot = process.getuid?.() === 0;
const userTest = isRoot ? test.skip : test;
// A test that passes the commit step needs the installed omp: that step loads omp's own
// commit helper. The worker image and the dev host have omp; the CI runner has none, like
// scripts/eval-bridge-contract.ts skips there.
const hasOmp = Bun.which("omp") !== null;
const ompTest = hasOmp ? test : test.skip;
const ompUserTest = hasOmp ? userTest : test.skip;
const ompRootTest = isRoot && hasOmp ? test : test.skip;
// These tests prove other steps; the fork step still runs. 32 fits three parallel
// canaries plus bun's threads under the root gate's 256-task job cap
// (VM_VALIDATE.maxProcesses). "a healthy turn HOME passes every step" and "a process
// cap below the fork count fails fork" keep the default 300.
const GATE_FORKS = { OTTR_CANARY_FORKS: "32" };

const roots: string[] = [];
const servers: Bun.Server<never>[] = [];
const priorForks = process.env.OTTR_CANARY_FORKS;
afterAll(() => {
	for (const s of servers) s.stop(true);
	for (const r of roots) rmSync(r, { recursive: true, force: true });
	if (priorForks === undefined) delete process.env.OTTR_CANARY_FORKS;
	else process.env.OTTR_CANARY_FORKS = priorForks;
});

function sqliteStore(path: string): void {
	const db = new Database(path);
	db.run("PRAGMA user_version = 3");
	db.close();
}

function gitInit(repo: string): void {
	mkdirSync(repo, { recursive: true });
	const r = Bun.spawnSync(["git", "-C", repo, "init", "-q", "-b", "main"], {
		env: fixtureGitEnv(),
	});
	if (r.exitCode !== 0) throw new Error(r.stderr.toString());
}

interface Fixture {
	root: string;
	home: string;
	repo: string;
}

/** A healthy turn HOME (a real sqlite store, the omp run dir, a name-and-email git config:
 * the fixture supplies the commit identity itself) and a git repo as the turn cwd. */
function fixture(opts: { noGitconfig?: boolean } = {}): Fixture {
	const root = mkdtempSync(join(tmpdir(), "ottr-canary-"));
	roots.push(root);
	const home = join(root, "home");
	mkdirSync(join(home, ".omp", "agent"), { recursive: true });
	mkdirSync(join(home, ".omp", "run"));
	sqliteStore(join(home, ".omp", "agent", "agent.db"));
	if (!opts.noGitconfig)
		writeFileSync(
			join(home, ".gitconfig"),
			"[user]\n\tname = Canary Fixture\n\temail = canary@fixture.test\n",
		);
	const repo = join(root, "repo");
	gitInit(repo);
	return { root, home, repo };
}

/** One canary turn through the real classic dispatch path: startRun to serveWorker's /run. */
async function dispatch(fx: Fixture) {
	// The board and the worker both read this process's env: the turn HOME is the fixture,
	// and no XDG pointer moves git's config dir away from it.
	process.env.HOME = fx.home;
	delete process.env.XDG_CONFIG_HOME;
	const server = serveWorker({ port: 0, home: fx.home, token: "tok" });
	servers.push(server);
	const handle = await startRun({
		cwd: fx.repo,
		prompt: "",
		sessionDir: join(fx.root, "sessions"),
		extensionPath: null,
		resumeId: null,
		logPath: join(fx.root, "run.log"),
		dataRoot: fx.root,
		worker: { urls: [`http://127.0.0.1:${server.port}`], token: "tok" },
		canary: true,
	});
	return await handle.done;
}

/** Plants a mode fault for one call and restores the mode, so temp cleanup works. */
async function withMode<T>(
	path: string,
	mode: number,
	run: () => Promise<T>,
): Promise<T> {
	chmodSync(path, mode);
	try {
		return await run();
	} finally {
		chmodSync(path, 0o755);
	}
}

/** Runs the script directly, optionally behind a wrapper command. */
async function runCanary(
	cwd: string,
	env: Record<string, string>,
	prefix: string[] = [],
) {
	const proc = Bun.spawn([...prefix, process.execPath, CANARY_SCRIPT], {
		cwd,
		env,
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	return { stdout, stderr, exitCode };
}

function directEnv(home: string): Record<string, string> {
	const env = fixtureGitEnv();
	delete env.XDG_CONFIG_HOME;
	delete env.GIT_CONFIG_GLOBAL;
	return { ...env, HOME: home };
}

// dash names the process cap -p, bash -u.
const CAP =
	'ulimit -u "$0" 2>/dev/null || ulimit -p "$0" || exit 99; exec "$@"';
const capped = (limit: number, cmd: string[]): string[] => [
	"/bin/sh",
	"-c",
	CAP,
	String(limit),
	...cmd,
];

/** The processes the kernel counts for this uid. RLIMIT_NPROC also counts the uid's
 * processes in other pid namespaces (sibling containers), which /proc does not list, so
 * a binary search finds the lowest cap under which one more fork still works. `timeout`
 * forks once and fails at once when the fork fails. */
function nprocInUse(): number {
	const forks = (limit: number): boolean =>
		Bun.spawnSync(capped(limit, ["timeout", "5", "true"]), {
			stdout: "ignore",
			stderr: "ignore",
		}).exitCode === 0;
	const hard = /^Max processes\s+\S+\s+(\d+)/m.exec(
		readFileSync("/proc/self/limits", "utf8"),
	)?.[1];
	let lo = 0;
	let hi = hard === undefined ? 1 << 22 : Number(hard);
	if (!forks(hi)) throw new Error(`no fork under the hard process cap ${hi}`);
	while (hi - lo > 1) {
		const mid = Math.floor((lo + hi) / 2);
		if (forks(mid)) hi = mid;
		else lo = mid;
	}
	return hi;
}

describe("parseCanaryFailure", () => {
	test("takes the step and error of the last canary-fail line", () => {
		const tail = [
			"canary-fail store: an old line",
			"some noise canary-fail run: not at a line start",
			"canary-fail fork: EAGAIN: resource temporarily unavailable, posix_spawn 'sleep'\r",
			"trailing noise",
			"",
		].join("\n");
		expect(parseCanaryFailure(tail)).toEqual({
			step: "fork",
			error: "EAGAIN: resource temporarily unavailable, posix_spawn 'sleep'",
		});
		expect(parseCanaryFailure("canary-step store ok\nnoise\n")).toBeNull();
	});
});

describe("canaryForks", () => {
	test("takes a positive decimal integer, else the default", () => {
		expect(canaryForks({})).toBe(CANARY_FORKS);
		expect(CANARY_FORKS).toBe(300);
		expect(canaryForks({ OTTR_CANARY_FORKS: "32" })).toBe(32);
		for (const bad of ["0", "-5", "abc", "", "1e3", " 7"])
			expect(canaryForks({ OTTR_CANARY_FORKS: bad })).toBe(CANARY_FORKS);
	});

	test("any string gives the default or the positive integer it spells", async () => {
		await fc.assert(
			fc.property(fc.oneof(fc.string(), fc.nat().map(String)), (s) => {
				const n = canaryForks({ OTTR_CANARY_FORKS: s });
				return (
					n === CANARY_FORKS ||
					(Number.isSafeInteger(n) && n > 0 && String(n) === s)
				);
			}),
			{ seed: 1526, numRuns: 150 },
		);
	});
});

describe("canary turn through the classic dispatch path", () => {
	ompUserTest(
		"a healthy turn HOME passes every step",
		async () => {
			const fx = fixture();
			const r = await dispatch(fx);
			expect(parseCanaryFailure(r.stderrTail)).toBeNull();
			expect(r.exitCode).toBe(0);
			// The commit step ran in the dispatched cwd.
			const log = Bun.spawnSync(
				["git", "-C", fx.repo, "log", "-1", "--format=%s"],
				{ env: fixtureGitEnv() },
			);
			expect(log.stdout.toString().trim()).toBe("canary");
		},
		30_000,
	);

	userTest(
		"a store without access fails store",
		async () => {
			const fx = fixture();
			const db = join(fx.home, ".omp", "agent", "agent.db");
			const r = await withMode(db, 0o000, () => dispatch(fx));
			expect(parseCanaryFailure(r.stderrTail)).toEqual({
				step: "store",
				error: `EACCES: permission denied, open '${db}'`,
			});
			expect(r.exitCode).toBe(1);
		},
		30_000,
	);

	userTest(
		"an omp run dir without access fails run",
		async () => {
			const fx = fixture();
			const run = join(fx.home, ".omp", "run");
			const r = await withMode(run, 0o000, () => dispatch(fx));
			expect(parseCanaryFailure(r.stderrTail)?.step).toBe("run");
			expect(r.exitCode).toBe(1);
		},
		30_000,
	);

	// Without access to its XDG config dir, omp's commit helper cannot create its diff
	// cache: the commit.draft failure of the operator report (docs/WORKERS.md, "Operator
	// report and post-deployment checks"). The commit step fails before git-status runs.
	ompUserTest(
		"a git config dir without access fails the commit helper",
		async () => {
			const fx = fixture();
			const config = join(fx.home, ".config");
			mkdirSync(join(config, "git"), { recursive: true });
			writeFileSync(join(config, "git", "config"), "[core]\n");
			const r = await withMode(config, 0o000, () => dispatch(fx));
			const fail = parseCanaryFailure(r.stderrTail);
			expect(fail?.step).toBe("commit");
			// omp 19.1.1 names the diff cache; omp 19.8.14 fails earlier, at
			// the attribute file read (OTTR-1599). Same fault, both accepted.
			expect(fail?.error).toMatch(
				/diff-cache|An attribute file could not be read/,
			);
			expect(r.exitCode).toBe(1);
		},
		30_000,
	);
});

describe("canary turn script", () => {
	ompTest(
		"a store lock that clears inside the busy timeout passes",
		async () => {
			const fx = fixture();
			const db = join(fx.home, ".omp", "agent", "agent.db");
			const holder = new Database(db);
			let open = true;
			const release = () => {
				if (!open) return;
				holder.run("COMMIT");
				holder.close();
				open = false;
			};
			try {
				holder.run("BEGIN EXCLUSIVE");
				// The lock clears inside the busy timeout, so the store step waits for it
				// instead of failing at once (the 2026-12-03 roll failed asset-forge here).
				// A real timer, not fake ones: the canary is a separate process and prints
				// nothing while the store step waits on the sqlite lock, so the test has no
				// signal to await and must release the lock on the real clock.
				setTimeout(release, 400);
				const r = await runCanary(fx.repo, {
					...directEnv(fx.home),
					...GATE_FORKS,
				});
				expect(r.exitCode).toBe(0);
				expect(r.stderr).toBe("");
			} finally {
				release();
			}
		},
		30_000,
	);

	ompTest(
		"a turn home with no git identity commits with the built-in identity",
		async () => {
			const fx = fixture({ noGitconfig: true });
			const emptySystem = join(fx.root, "empty-system-gitconfig");
			writeFileSync(emptySystem, "");
			const env: Record<string, string> = {
				...directEnv(fx.home),
				...GATE_FORKS,
			};
			env.GIT_CONFIG_SYSTEM = emptySystem;
			for (const key of [
				"GIT_AUTHOR_NAME",
				"GIT_AUTHOR_EMAIL",
				"GIT_COMMITTER_NAME",
				"GIT_COMMITTER_EMAIL",
				"EMAIL",
			])
				delete env[key];
			const r = await runCanary(fx.repo, env);
			expect(r.stderr).toBe("");
			expect(r.exitCode).toBe(0);
			const log = Bun.spawnSync(
				["git", "-C", fx.repo, "log", "-1", "--format=%an <%ae>"],
				{ env: fixtureGitEnv() },
			);
			expect(log.stdout.toString().trim()).toBe("Ottr <ottr@localhost>");
		},
		30_000,
	);

	ompTest(
		"a home gitconfig keeps winning over the default",
		async () => {
			const fx = fixture();
			const r = await runCanary(fx.repo, {
				...directEnv(fx.home),
				...GATE_FORKS,
			});
			expect(r.stderr).toBe("");
			expect(r.exitCode).toBe(0);
			const log = Bun.spawnSync(
				["git", "-C", fx.repo, "log", "-1", "--format=%an <%ae>"],
				{ env: fixtureGitEnv() },
			);
			expect(log.stdout.toString().trim()).toBe(
				"Canary Fixture <canary@fixture.test>",
			);
		},
		30_000,
	);

	ompUserTest(
		"a process cap below the fork count fails fork",
		async () => {
			const fx = fixture();
			// About 10 of the 100 go to bun and git; the 300 sleeps overrun the rest.
			const r = await runCanary(
				fx.repo,
				directEnv(fx.home),
				capped(nprocInUse() + 100, []),
			);
			const fail = parseCanaryFailure(r.stderr);
			expect(fail?.step).toBe("fork");
			expect(fail?.error).toContain("EAGAIN");
			expect(r.stdout).toContain("canary-step git-status ok\n");
			expect(r.exitCode).toBe(1);
		},
		30_000,
	);

	ompUserTest(
		"the fork override fits the fork step under the same process cap",
		async () => {
			const fx = fixture();
			const r = await runCanary(
				fx.repo,
				{ ...directEnv(fx.home), ...GATE_FORKS },
				capped(nprocInUse() + 100, []),
			);
			expect(r.stderr).toBe("");
			expect(r.stdout).toContain("canary-step fork ok\n");
			expect(r.exitCode).toBe(0);
		},
		30_000,
	);

	ompTest(
		"the sync gate step passes only on HTTP 200 with canary true",
		async () => {
			const answers: Record<string, Response> = {};
			const seen: Headers[] = [];
			const board = Bun.serve({
				port: 0,
				hostname: "127.0.0.1",
				fetch: (req) => {
					seen.push(req.headers);
					const token = req.headers.get("x-run-token") ?? "";
					return answers[token] ?? new Response("no answer", { status: 500 });
				},
			});
			servers.push(board);
			const base = `http://127.0.0.1:${board.port}`;
			answers.pass = Response.json({ canary: true });
			answers.denied = Response.json({ canary: true }, { status: 403 });
			answers.synced = Response.json({ ok: true });
			// One fixture per run: the three commit steps run at the same time.
			const run = (token: string) => {
				const fx = fixture();
				return runCanary(fx.repo, {
					...directEnv(fx.home),
					...GATE_FORKS,
					OTTR_PROJECT: "agent-data",
					OTTR_BOARD_URL: base,
					OTTR_BOARD_TOKEN: "board-secret",
					OTTR_RUN_TOKEN: token,
				});
			};
			const [pass, denied, synced] = await Promise.all([
				run("pass"),
				run("denied"),
				run("synced"),
			]);
			expect(pass.stderr).toBe("");
			expect(pass.exitCode).toBe(0);
			expect(pass.stdout).toContain("canary-step sync-gate ok\n");
			expect(parseCanaryFailure(denied.stderr)?.step).toBe("sync-gate");
			expect(parseCanaryFailure(synced.stderr)?.step).toBe("sync-gate");
			expect(seen.length).toBe(3);
			for (const h of seen) {
				expect(h.get("origin")).toBe(base);
				expect(h.get("x-board-token")).toBe("board-secret");
			}
		},
		30_000,
	);
});

// The real second uid: serveWorker drops the turn to the project's hashed uid in its turn
// home (fixture shape of workers.test.ts "serveWorker turn identity"). bun and this
// checkout must be readable for that uid, as they are in the worker image.
ompRootTest(
	"a canary turn under a real second uid passes and names the historic faults [requires uid 0]",
	async () => {
		// The worker env copies process.env, so the override reaches the dispatched
		// canary; afterAll restores the prior value.
		process.env.OTTR_CANARY_FORKS = GATE_FORKS.OTTR_CANARY_FORKS;
		const workerHome = uidFixtureDir("ottr-canary-worker-");
		const homesRoot = uidFixtureDir("ottr-canary-homes-");
		const ws = uidFixtureDir("ottr-canary-ws-");
		const sessions = uidFixtureDir("ottr-canary-sessions-");
		roots.push(workerHome, homesRoot, ws, sessions);
		chmodSync(sessions, 0o1777);
		const passwd = join(homesRoot, "passwd");
		const group = join(homesRoot, "group");
		writeFileSync(passwd, "root:x:0:0:root:/root:/bin/bash\n");
		writeFileSync(group, "root:x:0:\n");
		const project = "canary-proj";
		const repo = join(ws, project);
		gitInit(repo);
		// The healthy boot state of the shared store (bootTurnIsolation, OTTR-1291).
		const omp = join(workerHome, ".omp");
		const agentDir = join(omp, "agent");
		mkdirSync(agentDir, { recursive: true });
		chmodSync(agentDir, 0o1777);
		const db = join(agentDir, "agent.db");
		sqliteStore(db);
		chmodSync(db, 0o666);
		// The flat turn home links the worker home's git config dir. The config
		// carries the committer identity: the canary turn's commit helper runs
		// as the final turn uid, whose only identity source is this file.
		const config = join(workerHome, ".config");
		mkdirSync(join(config, "git"), { recursive: true });
		writeFileSync(
			join(config, "git", "config"),
			"[core]\n[user]\n\tname = canary\n\temail = canary@localhost\n",
		);
		process.env.HOME = workerHome;
		delete process.env.XDG_CONFIG_HOME;
		const server = serveWorker({
			port: 0,
			token: "tok",
			home: workerHome,
			turnUid: {
				homesRoot,
				workerHome,
				dataRoots: [],
				workspaceRoot: ws,
				provisionPaths: { passwd, group },
			},
		});
		servers.push(server);
		// One fresh scratch worktree per turn, the layout runCanaries dispatches into
		// (`<project>/.worktrees/canary-<n>`, detached at HEAD): a turn never writes the
		// protected main checkout. All four exist before the first turn: that turn chowns
		// the git dir to the project uid, and root's git then refuses the repo as one of
		// dubious ownership.
		const fixtureGit = (args: string[]) => {
			const r = Bun.spawnSync(
				[
					"git",
					"-c",
					"user.name=canary",
					"-c",
					"user.email=canary@example.invalid",
					"-C",
					repo,
					...args,
				],
				{ env: fixtureGitEnv() },
			);
			if (r.exitCode !== 0) throw new Error(r.stderr.toString());
		};
		fixtureGit(["commit", "-q", "--allow-empty", "-m", "base"]);
		// OTTR-1400: a real project carries packed-refs (a clone writes them),
		// so the canary's commit step exercises the helper against the guard
		// layout the daemon prepares for this project (sticky .git).
		fixtureGit(["pack-refs", "--all", "--prune"]);
		const scratches = [1, 2, 3, 4].map((n) => {
			const scratch = join(repo, ".worktrees", `canary-${n}`);
			fixtureGit(["worktree", "add", "-q", "--detach", scratch, "HEAD"]);
			return scratch;
		});
		const turn = async () => {
			const scratch = scratches.shift();
			if (scratch === undefined) throw new Error("no scratch worktree left");
			const handle = await startRun({
				cwd: scratch,
				prompt: "",
				sessionDir: sessions,
				extensionPath: null,
				resumeId: null,
				logPath: join(homesRoot, "run.log"),
				dataRoot: homesRoot,
				worker: { urls: [`http://127.0.0.1:${server.port}`], token: "tok" },
				project,
				canary: true,
			});
			return await handle.done;
		};

		const healthy = await turn();
		expect(parseCanaryFailure(healthy.stderrTail)).toBeNull();
		expect(healthy.exitCode).toBe(0);

		// The 11-21 and 11-25 faults: a root omp run left the store root-owned 600 and the
		// shared run dir root-owned 700. The worker restores the store modes before each turn
		// (OTTR-1291), and the turn's run dir is its own (OTTR-1339): the canary passes.
		chmodSync(db, 0o600);
		mkdirSync(join(omp, "run"), { recursive: true });
		chmodSync(join(omp, "run"), 0o700);
		const repaired = await turn();
		expect(parseCanaryFailure(repaired.stderrTail)).toBeNull();
		expect(repaired.exitCode).toBe(0);

		// A store chain dir the worker does not repair: the turn uid cannot reach the store.
		chmodSync(omp, 0o700);
		try {
			const store = await turn();
			expect(parseCanaryFailure(store.stderrTail)?.step).toBe("store");
		} finally {
			chmodSync(omp, 0o755);
		}

		// The git config dir of another owner (OTTR-1339): omp's commit helper cannot
		// create its diff cache, so the commit step fails first.
		chmodSync(config, 0o700);
		try {
			const status = await turn();
			expect(parseCanaryFailure(status.stderrTail)?.step).toBe("commit");
		} finally {
			chmodSync(config, 0o755);
		}
	},
	30_000,
);

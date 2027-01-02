import { Database } from "bun:sqlite";
import { describe, expect, jest, test } from "bun:test";
import {
	type ChildProcess,
	execFileSync,
	type SpawnOptions,
	spawn,
} from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import {
	chmodSync,
	chownSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { type AddressInfo, createServer } from "node:net";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { fixtureGitEnv } from "./gitRepoEnv.ts";
import { readLayerUse } from "./layers.ts";
import {
	assertMergeHomeModel,
	type PreparedLocalMerge,
	prepareLocalMerge,
	setMergeBoardModelListForTests,
	setMergeModelProbeForTests,
	setMergeNpmHostsPathForTests,
} from "./mergeTurnUid.ts";
import {
	bootMirrorCaSnapshot,
	bootTrustsMirrorCa,
	defaultProbe,
	HOSTS_BEGIN,
	HOSTS_END,
	MAVEN_SERVICE,
	MIRROR_NPM_HOSTNAME,
	MIRROR_NPM_SERVICE,
	mirrorCaPath,
	resetBootMirrorCaForTests,
	resetMirrorProbeCache,
	SYSTEM_CA_BEGIN,
	setMirrorProbeForTests,
	snapshotBootMirrorCa,
} from "./mirror.ts";
import { freshModelList } from "./models.ts";
import { configOverlayPaths, startRun } from "./runner.ts";
import fc from "./test/properties.ts";
import { runMarkerPath } from "./tmpsweep.ts";
import { projectTurnUid } from "./turnUid.ts";

const project = "ottr";
const ids = projectTurnUid(project);
const uid = process.getuid?.();
const gid = process.getgid?.();
const canUseProjectUid =
	process.platform === "linux" &&
	(uid === 0 || (uid === ids.uid && gid === ids.gid));
const identityTest = canUseProjectUid ? test : test.skip;
const rootTest = process.platform === "linux" && uid === 0 ? test : test.skip;

function fixture() {
	// A private TMPDIR ancestor must not hide a cross-uid fixture.
	const root = mkdtempSync("/tmp/ottr-merge-uid-test-");
	chmodSync(root, 0o755);
	const workspaceRoot = join(root, "workspace");
	const cwd = join(workspaceRoot, project);
	const dataRoot = join(root, "data");
	const sessionDir = join(dataRoot, project, "sessions");
	const workerHome = join(root, "shared");
	const boardHome = join(root, "board");
	const homesRoot = join(root, "turn-homes");
	mkdirSync(cwd, { recursive: true });
	mkdirSync(sessionDir, { recursive: true });
	mkdirSync(join(workerHome, ".omp", "agent"), { recursive: true });
	mkdirSync(homesRoot);
	for (const path of [
		workspaceRoot,
		dataRoot,
		workerHome,
		join(workerHome, ".omp"),
		homesRoot,
	])
		chmodSync(path, 0o755);
	mkdirSync(boardHome, { mode: 0o700 });
	mkdirSync(join(boardHome, ".omp", "agent"), { recursive: true });
	const store = join(boardHome, ".omp", "agent", "agent.db");
	const db = new Database(store, { create: true });
	db.exec(
		"PRAGMA journal_mode=WAL; CREATE TABLE merge_fixture(value TEXT); INSERT INTO merge_fixture VALUES ('trusted board store')",
	);
	db.exec(
		"CREATE TABLE auth_credentials(id INTEGER PRIMARY KEY, provider TEXT NOT NULL, credential_type TEXT NOT NULL, data TEXT NOT NULL, disabled_cause TEXT, identity_key TEXT, created_at INTEGER, updated_at INTEGER)",
	);
	db.query(
		"INSERT INTO auth_credentials(provider, credential_type, identity_key, data, created_at, updated_at) VALUES (?, 'oauth', ?, ?, 1, 1)",
	).run(
		"fixture-provider",
		"fixture-account",
		JSON.stringify({
			access: "synthetic-access",
			refresh: "synthetic-refresh",
			expires: 1,
			accountId: "fixture-account",
		}),
	);
	writeFileSync(
		join(boardHome, ".omp", "auth-broker.token"),
		"synthetic-private-broker-file",
		{ mode: 0o600 },
	);
	chmodSync(store, 0o600);
	const privateStore = join(boardHome, "agent.db");
	writeFileSync(privateStore, "private fixture store", { mode: 0o600 });
	const gitconfig = join(boardHome, "gitconfig");
	writeFileSync(
		gitconfig,
		"[user]\n name = Configured Merge\n email = configured@example.invalid\n",
	);
	const provisionPaths = {
		passwd: join(root, "passwd"),
		group: join(root, "group"),
	};
	writeFileSync(provisionPaths.passwd, "");
	writeFileSync(provisionPaths.group, "");
	execFileSync("git", ["init", "-q", cwd], { env: fixtureGitEnv() });
	const previousEnv = new Map(
		[
			"OTTR_BOARD_OMP_HOME",
			"OTTR_SERVER_DATA_DIR",
			"OTTR_TURN_CACHE_ROOT",
			"TMPDIR",
			"GIT_AUTHOR_NAME",
			"GIT_AUTHOR_EMAIL",
			"GIT_COMMITTER_NAME",
			"GIT_COMMITTER_EMAIL",
			"OMP_AUTH_BROKER_URL",
			"OMP_AUTH_BROKER_TOKEN",
		].map((key) => [key, process.env[key]]),
	);
	process.env.OTTR_BOARD_OMP_HOME = boardHome;
	process.env.OTTR_SERVER_DATA_DIR = join(root, "overlays");
	process.env.OTTR_TURN_CACHE_ROOT = join(root, "server-cache");
	const privateTmp = join(root, "board-tmp");
	mkdirSync(privateTmp, { mode: 0o700 });
	process.env.TMPDIR = privateTmp;
	process.env.OMP_AUTH_BROKER_URL = "http://ambient.invalid";
	process.env.OMP_AUTH_BROKER_TOKEN = "synthetic-ambient-poison";
	for (const key of [
		"GIT_AUTHOR_NAME",
		"GIT_AUTHOR_EMAIL",
		"GIT_COMMITTER_NAME",
		"GIT_COMMITTER_EMAIL",
	])
		delete process.env[key];
	// A same-uid host can exercise prep and real spawn without CAP_SETUID.
	// The real child still reports its own kernel uid; this does not fake its result.
	const rootView =
		uid === 0 ? null : jest.spyOn(process, "getuid").mockReturnValue(0);
	return {
		root,
		cwd,
		sessionDir,
		workerHome,
		boardHome,
		privateStore,
		store,
		db,
		homesRoot,
		options: {
			cwd,
			project,
			prompt: "probe",
			sessionDir,
			resumeId: null,
			extensionPath: null,
			dataRoot,
			logPath: join(dataRoot, project, "run.log"),
			localMerge: { workspaceRoot, homesRoot, provisionPaths },
			authBroker: {
				url: "http://127.0.0.1:1",
				token: "synthetic-merge-broker-grant",
			},
			env: { ...fixtureGitEnv(), GIT_CONFIG_GLOBAL: gitconfig },
		},
		cleanup: () => {
			db.close();
			rootView?.mockRestore();
			for (const [key, value] of previousEnv) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
			rmSync(root, { recursive: true, force: true });
		},
	};
}

function fakeChild() {
	return Object.assign(new EventEmitter(), {
		stdin: new PassThrough(),
		stdout: new PassThrough(),
		stderr: new PassThrough(),
	}) as unknown as ChildProcess;
}

identityTest(
	"the merge home's model preflight refuses a model that home cannot resolve",
	async () => {
		const f = fixture();
		const env: Record<string, string | undefined> = { ...f.options.env };
		delete env.HOME;
		setMergeModelProbeForTests(async () => ["other/model"]);
		// The home's catalog is not the whole truth: the run's provider access
		// rides the auth broker (OTTR-1531), so a miss falls to the board's own
		// list. A model neither list shows refuses.
		let boardReads = 0;
		setMergeBoardModelListForTests(async () => {
			boardReads += 1;
			return ["other/model"];
		});
		try {
			await expect(
				prepareLocalMerge(
					{ ...f.options.localMerge, model: "openai-codex/gpt-6.2-sol:max" },
					project,
					f.cwd,
					f.sessionDir,
					env,
					null,
				),
			).rejects.toThrow(
				"the merge turn cannot start on model openai-codex/gpt-6.2-sol:max",
			);
			expect(boardReads).toBe(1);
		} finally {
			setMergeModelProbeForTests(null);
			setMergeBoardModelListForTests(null);
			f.cleanup();
		}
	},
);

identityTest(
	"the merge home's model preflight reads the prepared home and passes a listed model",
	async () => {
		const f = fixture();
		const env: Record<string, string | undefined> = { ...f.options.env };
		delete env.HOME;
		const homes: string[] = [];
		let boardReads = 0;
		setMergeBoardModelListForTests(async () => {
			boardReads += 1;
			return [];
		});
		setMergeModelProbeForTests(async (probeEnv) => {
			homes.push(String(probeEnv.HOME));
			return ["openai-codex/gpt-6.2-sol"];
		});
		let prepared: PreparedLocalMerge | null = null;
		try {
			prepared = await prepareLocalMerge(
				{ ...f.options.localMerge, model: "openai-codex/gpt-6.2-sol:max" },
				project,
				f.cwd,
				f.sessionDir,
				env,
				null,
			);
			// The probe ran once, on the runtime merge home prepareMergeHome
			// wrote — never the turn home or the board home.
			expect(homes).toHaveLength(1);
			expect(homes[0]).toContain("ottr-run-merge-config-");
			expect(homes[0]).not.toBe(join(f.homesRoot, project, "home"));
			// A listing in the home's catalog resolves the model: no board read.
			expect(boardReads).toBe(0);
			prepared.release();
			prepared = null;
		} finally {
			setMergeModelProbeForTests(null);
			setMergeBoardModelListForTests(null);
			prepared?.release();
			f.cleanup();
		}
	},
);

identityTest(
	"the merge home's model preflight runs only when the identity carries a model",
	async () => {
		const f = fixture();
		const env: Record<string, string | undefined> = { ...f.options.env };
		delete env.HOME;
		let probes = 0;
		let boardReads = 0;
		// An empty catalog refuses every model: if the probe ran without a
		// model set, this preparation must fail, so probes === 0 is the proof.
		setMergeModelProbeForTests(async () => {
			probes += 1;
			return [];
		});
		setMergeBoardModelListForTests(async () => {
			boardReads += 1;
			return [];
		});
		let prepared: PreparedLocalMerge | null = null;
		try {
			prepared = await prepareLocalMerge(
				f.options.localMerge,
				project,
				f.cwd,
				f.sessionDir,
				env,
				null,
			);
			expect(probes).toBe(0);
			// No model: the preflight never runs, so no board read either.
			expect(boardReads).toBe(0);
			prepared.release();
			prepared = null;
		} finally {
			setMergeModelProbeForTests(null);
			setMergeBoardModelListForTests(null);
			prepared?.release();
			f.cleanup();
		}
	},
);

// OTTR-1509: the probe runs omp as the turn uid, and every state database it
// opens sits behind the daemon-created scratch dir (the home's agent.db link
// targets scratch/omp-state). This test exercises the real probe — no seam:
// prepareLocalMerge must hand the state to the uid before it probes, or the
// probe dies with SQLiteError "unable to open database file" for every merge
// of a card with its own model. A root host runs the probe as a real second
// uid and fails this test on the pre-fix ordering; a same-uid host (this dev
// container) cannot model the daemon's ownership, so its red path never fires
// there.
identityTest(
	"the real merge-home model probe runs on the handed-over state",
	async () => {
		const f = fixture();
		const env: Record<string, string | undefined> = { ...f.options.env };
		delete env.HOME;
		// The real probe must stay deterministic: the fixture's ambient broker
		// env (dead http://ambient.invalid) makes omp retry auth for up to 30s.
		// The state hand-over under test does not touch broker auth.
		delete env.OMP_AUTH_BROKER_URL;
		delete env.OMP_AUTH_BROKER_TOKEN;
		// omp's merge-home catalog comes from the model registry snapshot, plus
		// the static catalog of every provider the env configures. The fixture
		// registry is empty, so a synthetic provider key gives the probe a
		// catalog to resolve the card's model from, independent of the host's
		// ambient credentials.
		env.ZAI_API_KEY = "synthetic-probe-key";
		setMergeModelProbeForTests(null);
		let prepared: PreparedLocalMerge | null = null;
		try {
			prepared = await prepareLocalMerge(
				{ ...f.options.localMerge, model: "zai/glm-5.3-flash:max" },
				project,
				f.cwd,
				f.sessionDir,
				env,
				null,
			);
			// The hand-over precedes the probe: the uid owns the scratch dir the
			// state databases sit behind, so the probe's omp opened them.
			expect(statSync(prepared.scratch).uid).toBe(prepared.ids.uid);
			expect(statSync(prepared.scratch).gid).toBe(prepared.ids.gid);
			prepared.release();
			prepared = null;
		} finally {
			setMergeModelProbeForTests(null);
			setMergeBoardModelListForTests(null);
			prepared?.release();
			f.cleanup();
		}
	},
);

// OTTR-1532: the prepared merge home's catalog comes up empty when no provider
// key configures the env — the registry snapshot is empty and the default
// static catalog stays hidden behind it. The run's provider access rides the
// auth broker, whose providers never appear in that catalog, so the preflight
// must fall to the board's own model list (the model route's catalog read).
// This test exercises the real probe — no seam — as the turn uid on the real
// preparation path; the board-list seam stands in for the board's
// `omp models --json` read. The pre-fix code refuses this same preparation
// with "the merge home's omp lists no models".
identityTest(
	"the real merge-home probe passes a board-listed model the home does not list",
	async () => {
		const f = fixture();
		const env: Record<string, string | undefined> = { ...f.options.env };
		delete env.HOME;
		// Dead ambient broker env makes omp retry auth for up to 30s (OTTR-1509).
		delete env.OMP_AUTH_BROKER_URL;
		delete env.OMP_AUTH_BROKER_TOKEN;
		// No provider key configures the probe env, so the real probe's catalog
		// in the prepared home cannot resolve the model (the fixture registry
		// is empty and the merge home hides the default static catalog).
		delete env.ZAI_API_KEY;
		setMergeModelProbeForTests(null);
		let boardReads = 0;
		setMergeBoardModelListForTests(async () => {
			boardReads += 1;
			// The board's own list shows the card's model: the model route's
			// catalog read validated it when the card was filed.
			return ["zai/glm-5.3-flash"];
		});
		let prepared: PreparedLocalMerge | null = null;
		try {
			prepared = await prepareLocalMerge(
				{ ...f.options.localMerge, model: "zai/glm-5.3-flash:max" },
				project,
				f.cwd,
				f.sessionDir,
				env,
				null,
			);
			// The board list was consulted: the real probe's catalog lacked the
			// model, and the fallback resolved it.
			expect(boardReads).toBe(1);
			prepared.release();
			prepared = null;
		} finally {
			setMergeModelProbeForTests(null);
			setMergeBoardModelListForTests(null);
			prepared?.release();
			f.cleanup();
		}
	},
);

// OTTR-1532: the preflight probe must see the provider access the run itself
// gets. The broker env rides the run env only after the preparation returns,
// so prepareLocalMerge pins the explicit grant on the probe env itself; an
// ambient broker value must not win.
identityTest(
	"the model preflight probes with the explicit auth broker grant",
	async () => {
		const f = fixture();
		const env: Record<string, string | undefined> = {
			...f.options.env,
			OMP_AUTH_BROKER_URL: "http://ambient.invalid",
			OMP_AUTH_BROKER_TOKEN: "synthetic-ambient-poison",
		};
		delete env.HOME;
		const probeEnvs: (Record<string, string | undefined> | null)[] = [];
		setMergeModelProbeForTests(async (probeEnv) => {
			// Snapshot at probe time: the returned env object keeps mutating after
			// the preparation, so a live reference would read the final state.
			probeEnvs.push({ ...probeEnv });
			return ["openai-codex/gpt-6.2-sol"];
		});
		setMergeBoardModelListForTests(async () => []);
		let prepared: PreparedLocalMerge | null = null;
		try {
			prepared = await prepareLocalMerge(
				{ ...f.options.localMerge, model: "openai-codex/gpt-6.2-sol:max" },
				project,
				f.cwd,
				f.sessionDir,
				env,
				f.options.authBroker,
			);
			expect(probeEnvs).toHaveLength(1);
			// The probe env carries the explicit grant, never the ambient value.
			const probeEnv = probeEnvs[0] as Record<string, string | undefined>;
			expect(probeEnv.OMP_AUTH_BROKER_URL).toBe(f.options.authBroker.url);
			expect(probeEnv.OMP_AUTH_BROKER_TOKEN).toBe(f.options.authBroker.token);
			// The run env keeps the grant too.
			expect(prepared.env.OMP_AUTH_BROKER_URL).toBe(f.options.authBroker.url);
			expect(prepared.env.OMP_AUTH_BROKER_TOKEN).toBe(
				f.options.authBroker.token,
			);
			prepared.release();
			prepared = null;
		} finally {
			setMergeModelProbeForTests(null);
			setMergeBoardModelListForTests(null);
			prepared?.release();
			f.cleanup();
		}
	},
);

// OTTR-1532 (send-back 1): the fallback's default board-list reader —
// productionBoardModelList → modelList() — is the code that decides the fix in
// production. This test runs it for real: it primes the reader's process cache
// through freshModelList with a controlled `omp models --json` payload, calls
// assertMergeHomeModel with no board-list seam, and clears the cache with a
// failing spawn afterwards. A production reader that answers an empty list
// (or a fallback that never consults it) fails this test.
test("the merge preflight's board fallback reads the board's own model list", async () => {
	const payload = JSON.stringify({
		models: [
			{
				provider: "zai",
				kind: "chat",
				id: "glm-5.3-flash",
				selector: "zai/glm-5.3-flash",
				name: "GLM 5.3 Flash",
				contextWindow: 128000,
			},
		],
	});
	const spawnOnce = (out: string): typeof spawn => {
		const child = fakeChild();
		queueMicrotask(() => {
			child.stdout?.emit("data", Buffer.from(out));
			child.emit("close", 0);
		});
		return (() => child) as unknown as typeof spawn;
	};
	// The merge home's probe lists nothing: the fallback must run.
	setMergeModelProbeForTests(async () => []);
	try {
		// Prime the production reader's process cache.
		await freshModelList(spawnOnce(payload));
		await expect(
			assertMergeHomeModel(
				{ HOME: "/tmp" },
				projectTurnUid("ottr"),
				"zai/glm-5.3-flash:max",
			),
		).resolves.toBeUndefined();
	} finally {
		setMergeModelProbeForTests(null);
		// modelList clears its cache on junk output, so no other test sees
		// the primed catalog.
		await freshModelList(spawnOnce("not json"));
	}
});

// OTTR-1532 (send-back 1): the production wiring of the broker pin is the
// `o.authBroker` argument at the startRun call site (src/runner.ts). This test
// runs the real startRun with a card model set and snapshots the probe env at
// probe time: the explicit grant must ride the probe env, and the ambient
// poison values must lose.
identityTest(
	"the merge dispatch pins the explicit broker grant on the preflight probe env",
	async () => {
		const f = fixture();
		const primary = crypto.randomUUID();
		const secondary = crypto.randomUUID();
		const githubReadEnv = Object.freeze({
			GH_TOKEN: crypto.randomUUID(),
			PIXELLAB_API_TOKEN: secondary,
		});
		const env: Record<string, string> = {
			...f.options.env,
			OMP_AUTH_BROKER_URL: "http://project.invalid",
			OMP_AUTH_BROKER_TOKEN: "synthetic-project-poison",
			PIXELLAB_API_TOKEN: primary,
		};
		delete env.HOME;
		let launchEnv: Record<string, string | undefined> | undefined;
		const probeEnvs: (Record<string, string | undefined> | null)[] = [];
		setMergeModelProbeForTests(async (probeEnv) => {
			probeEnvs.push({ ...probeEnv });
			return ["openai-codex/gpt-6.2-sol"];
		});
		const child = fakeChild();
		try {
			const handle = await startRun({
				...f.options,
				localMerge: {
					...f.options.localMerge,
					model: "openai-codex/gpt-6.2-sol:max",
				},
				env,
				githubReadEnv,
				launcher: (_command, _args, options) => {
					launchEnv = { ...options.env };
					return child;
				},
			});
			child.emit("close", 0);
			await handle.done;
			expect(probeEnvs).toHaveLength(1);
			const probeEnv = probeEnvs[0] as Record<string, string | undefined>;
			expect(probeEnv.OMP_AUTH_BROKER_URL).toBe(f.options.authBroker.url);
			expect(probeEnv.OMP_AUTH_BROKER_TOKEN).toBe(f.options.authBroker.token);
			expect(probeEnv).not.toHaveProperty("PIXELLAB_API_TOKEN");
			expect(launchEnv).not.toHaveProperty("PIXELLAB_API_TOKEN");
			expect(launchEnv?.GH_TOKEN).toBe(githubReadEnv.GH_TOKEN);
			expect(env.PIXELLAB_API_TOKEN).toBe(primary);
			expect(githubReadEnv.PIXELLAB_API_TOKEN).toBe(secondary);
		} finally {
			setMergeModelProbeForTests(null);
			setMergeBoardModelListForTests(null);
			f.cleanup();
		}
	},
);

identityTest("a retro run gets no GitHub read token", async () => {
	const f = fixture();
	const token = crypto.randomUUID();
	let launchEnv: Record<string, string | undefined> = {};
	const child = fakeChild();
	try {
		const handle = await startRun({
			...f.options,
			localMerge: { ...f.options.localMerge, readOnly: true },
			tools: "read,grep,glob,report_outcome,propose_task",
			env: { ...f.options.env, OTTR_RETRO: "1" },
			githubReadEnv: { GH_TOKEN: token, GH_ENTERPRISE_TOKEN: token },
			launcher: (_command, _args, options) => {
				launchEnv = { ...options.env };
				return child;
			},
		});
		child.emit("close", 0);
		await handle.done;
		expect(launchEnv.OTTR_RETRO).toBe("1");
		expect(launchEnv).not.toHaveProperty("GH_TOKEN");
		expect(launchEnv).not.toHaveProperty("GH_ENTERPRISE_TOKEN");
		expect(Object.values(launchEnv)).not.toContain(token);
	} finally {
		f.cleanup();
	}
});

identityTest(
	"sequential preparations exclude provider credentials and pin the explicit broker grant",
	async () => {
		const f = fixture();
		const before = f.db.query("SELECT * FROM auth_credentials").all();
		const mode = statSync(f.store).mode;
		try {
			for (let run = 0; run < 2; run++) {
				const child = fakeChild();
				const handle = await startRun({
					...f.options,
					env: {
						...f.options.env,
						OMP_AUTH_BROKER_URL: "http://project.invalid",
						OMP_AUTH_BROKER_TOKEN: "synthetic-project-poison",
					},
					launcher: (_command, _args, options) => {
						expect(options.env?.OMP_AUTH_BROKER_URL).toBe(
							f.options.authBroker.url,
						);
						expect(options.env?.OMP_AUTH_BROKER_TOKEN).toBe(
							f.options.authBroker.token,
						);
						const home = String(options.env?.HOME);
						expect(existsSync(join(home, ".omp", "auth-broker.token"))).toBe(
							false,
						);
						const snapshot = new Database(
							join(home, ".omp", "agent", "agent.db"),
						);
						try {
							expect(
								snapshot.query("SELECT * FROM auth_credentials").all(),
							).toEqual([]);
							expect(
								snapshot.query("SELECT value FROM merge_fixture").all(),
							).toEqual([{ value: "trusted board store" }]);
							snapshot
								.query(
									"INSERT INTO auth_credentials(provider, credential_type, identity_key, data) VALUES (?, 'oauth', ?, ?)",
								)
								.run(
									"fixture-provider",
									"fixture-account",
									'{"refresh":"synthetic-child-refresh"}',
								);
						} finally {
							snapshot.close();
						}
						return child;
					},
				});
				child.stderr?.emit("data", Buffer.from(f.options.authBroker.token));
				child.emit("close", 0);
				await handle.done;
				expect(f.db.query("SELECT * FROM auth_credentials").all()).toEqual(
					before,
				);
				expect(readFileSync(f.options.logPath, "utf8")).not.toContain(
					f.options.authBroker.token,
				);
				expect(statSync(f.store).mode).toBe(mode);
			}
		} finally {
			f.cleanup();
		}
	},
);

identityTest("a missing explicit broker refuses spawn", async () => {
	const f = fixture();
	let launches = 0;
	const layer = join(f.boardHome, ".alate", "layers", "missing-broker");
	mkdirSync(join(layer, ".omp", "agent"), { recursive: true });
	symlinkSync("layers/missing-broker", join(f.boardHome, ".alate", "current"));
	try {
		await expect(
			startRun({
				...f.options,
				authBroker: null,
				launcher: () => {
					launches++;
					return fakeChild();
				},
			}),
		).rejects.toThrow("requires an explicit auth broker");
		expect(launches).toBe(0);
		expect(existsSync(join(f.homesRoot, project, "home"))).toBe(false);
		expect(readLayerUse(f.boardHome)).toEqual([]);
		expect(statSync(f.boardHome).mode & 0o777).toBe(0o700);
		expect(statSync(f.store).mode & 0o777).toBe(0o600);
	} finally {
		f.cleanup();
	}
});

identityTest(
	"an escaped config link refuses prep and launches no child",
	async () => {
		const f = fixture();
		let launches = 0;
		try {
			const outside = join(f.workerHome, "escaped-config.yml");
			const config = join(f.boardHome, ".omp", "agent", "config.yml");
			const content = "model: outside-fixture\n";
			writeFileSync(outside, content, { mode: 0o600 });
			const mode = statSync(outside).mode;
			symlinkSync(outside, config);
			await expect(
				startRun({
					...f.options,
					launcher: () => {
						launches++;
						return fakeChild();
					},
				}),
			).rejects.toThrow(
				`merge turn configuration source escapes the board home: ${config}`,
			);
			expect(launches).toBe(0);
			expect(readFileSync(outside, "utf8")).toBe(content);
			expect(statSync(outside).mode).toBe(mode);
		} finally {
			f.cleanup();
		}
	},
);

identityTest.each([0o620, 0o602])(
	"a writable config source with mode %i refuses prep and launches no child",
	async (writableMode) => {
		const f = fixture();
		let launches = 0;
		try {
			const config = join(f.boardHome, ".omp", "agent", "config.yml");
			const content = "model: writable-fixture\n";
			writeFileSync(config, content);
			chmodSync(config, writableMode);
			const mode = statSync(config).mode;
			await expect(
				startRun({
					...f.options,
					launcher: () => {
						launches++;
						return fakeChild();
					},
				}),
			).rejects.toThrow(
				`merge turn configuration source is writable or not daemon-owned: ${config}`,
			);
			expect(launches).toBe(0);
			expect(readFileSync(config, "utf8")).toBe(content);
			expect(statSync(config).mode).toBe(mode);
		} finally {
			f.cleanup();
		}
	},
);

describe("local merge project identity", () => {
	identityTest(
		'unchanged Android command ANDROID_HOME="$HOME/android-sdk"; mkdir -p "$ANDROID_HOME/licenses" succeeds',
		async () => {
			const f = fixture();
			try {
				const handle = await startRun({
					...f.options,
					launcher: (_command, _args, options) =>
						spawn(
							"/bin/sh",
							[
								"-c",
								`
set -eu
ANDROID_HOME="$HOME/android-sdk"; mkdir -p "$ANDROID_HOME/licenses"
printf accepted > "$ANDROID_HOME/licenses/probe"
test "$(cat "$ANDROID_HOME/licenses/probe")" = accepted
printf '{"type":"agent_end","isTerminal":true,"messages":[{"role":"assistant","content":[{"type":"text","text":"android uid=%s"}]}]}\\n' "$(id -u)"
`,
							],
							options,
						),
				});
				const result = await handle.done;
				expect(result.stderrTail).toBe("");
				expect(result.exitCode).toBe(0);
				expect(result.finalText).toBe(`android uid=${ids.uid}`);
			} finally {
				f.cleanup();
			}
		},
	);

	identityTest(
		"seeded cache store lands read-only in the child's XDG_CACHE_HOME",
		async () => {
			const f = fixture();
			try {
				const seedDir = join(
					f.boardHome,
					".ottr",
					"cache-seeds",
					project,
					"xdg",
					"clipshelf",
					"robolectric-all",
					"ids",
				);
				mkdirSync(seedDir, { recursive: true, mode: 0o755 });
				for (let dir = seedDir; dir !== f.boardHome; dir = dirname(dir))
					chmodSync(dir, 0o755);
				const jar = join(seedDir, "android-all-instrumented-x.jar");
				writeFileSync(jar, "synthetic-robolectric-jar", { mode: 0o444 });
				const handle = await startRun({
					...f.options,
					launcher: (_command, _args, options) =>
						spawn(
							"/bin/sh",
							[
								"-c",
								`
set -eu
f="$XDG_CACHE_HOME/clipshelf/robolectric-all/ids/android-all-instrumented-x.jar"
test "$(cat "$f")" = synthetic-robolectric-jar
test "\${GRADLE_RO_DEP_CACHE-unset}" = unset
if (printf x >> "$f") 2>/dev/null; then exit 9; fi
printf '{"type":"agent_end","isTerminal":true,"messages":[{"role":"assistant","content":[{"type":"text","text":"seeded"}]}]}\\n'
`,
							],
							options,
						),
				});
				const result = await handle.done;
				expect(result.stderrTail).toBe("");
				expect(result.exitCode).toBe(0);
				expect(result.finalText).toBe("seeded");
			} finally {
				f.cleanup();
			}
		},
	);

	identityTest(
		"seeded gradle store lands read-only as the child's GRADLE_RO_DEP_CACHE",
		async () => {
			const f = fixture();
			try {
				const gradle = join(
					f.boardHome,
					".ottr",
					"cache-seeds",
					project,
					"gradle",
				);
				const body = "synthetic-gradle-jar";
				const sha1 = createHash("sha1").update(body).digest("hex");
				const jarRel = `modules-2/files-2.1/org.example/lib/1.0/${sha1}/lib-1.0.jar`;
				const metaRel = "modules-2/metadata-2.107/descriptors/x/descriptor.bin";
				for (const [rel, content] of [
					[jarRel, body],
					[metaRel, "metadata"],
				] as const) {
					const file = join(gradle, rel);
					mkdirSync(dirname(file), { recursive: true, mode: 0o755 });
					writeFileSync(file, content, { mode: 0o444 });
				}
				for (const rel of [jarRel, metaRel])
					for (
						let dir = dirname(join(gradle, rel));
						dir !== f.boardHome;
						dir = dirname(dir)
					)
						chmodSync(dir, 0o755);
				const handle = await startRun({
					...f.options,
					launcher: (_command, _args, options) =>
						spawn(
							"/bin/sh",
							[
								"-c",
								`
set -eu
f="$GRADLE_RO_DEP_CACHE/${jarRel}"
if (printf x >> "$f") 2>/dev/null; then exit 9; fi
printf '{"type":"agent_end","isTerminal":true,"messages":[{"role":"assistant","content":[{"type":"text","text":"%s|%s"}]}]}\\n' "$GRADLE_RO_DEP_CACHE" "$(cat "$f")"
`,
							],
							options,
						),
				});
				const result = await handle.done;
				expect(result.stderrTail).toBe("");
				expect(result.exitCode).toBe(0);
				expect(result.finalText).toMatch(
					/^\/tmp\/ottr-run-merge-config-[^/]+\/gradle-ro\|synthetic-gradle-jar$/,
				);
			} finally {
				f.cleanup();
			}
		},
	);

	identityTest(
		"a symlink in the gradle seed store refuses prep and launches no child",
		async () => {
			const f = fixture();
			try {
				const modules = join(
					f.boardHome,
					".ottr",
					"cache-seeds",
					project,
					"gradle",
					"modules-2",
				);
				mkdirSync(join(modules, "metadata-2.107"), {
					recursive: true,
					mode: 0o755,
				});
				for (
					let dir = join(modules, "metadata-2.107");
					dir !== f.boardHome;
					dir = dirname(dir)
				)
					chmodSync(dir, 0o755);
				const link = join(modules, "metadata-2.107", "descriptor.bin");
				symlinkSync("/etc/passwd", link);
				let launches = 0;
				await expect(
					startRun({
						...f.options,
						launcher: () => {
							launches++;
							return fakeChild();
						},
					}),
				).rejects.toThrow(link);
				expect(launches).toBe(0);
			} finally {
				f.cleanup();
			}
		},
	);

	identityTest(
		"a symlink in the cache seed store refuses prep and launches no child",
		async () => {
			const f = fixture();
			try {
				const xdg = join(f.boardHome, ".ottr", "cache-seeds", project, "xdg");
				mkdirSync(xdg, { recursive: true, mode: 0o755 });
				for (let dir = xdg; dir !== f.boardHome; dir = dirname(dir))
					chmodSync(dir, 0o755);
				const link = join(xdg, "planted");
				symlinkSync("/etc/passwd", link);
				let launches = 0;
				await expect(
					startRun({
						...f.options,
						launcher: () => {
							launches++;
							return fakeChild();
						},
					}),
				).rejects.toThrow(link);
				expect(launches).toBe(0);
			} finally {
				f.cleanup();
			}
		},
	);

	identityTest.each([0o022, 0o077])(
		"real local child uses the project uid, protected config, writable state, scratch, cache and sessions under umask %i",
		async (umask) => {
			const f = fixture();
			const previousUmask = process.umask(umask);
			let launched: SpawnOptions | undefined;
			let scratch = "";
			let runtime = "";
			try {
				const skill = join(f.boardHome, ".claude", "skills", "fixture");
				mkdirSync(skill, { recursive: true });
				writeFileSync(join(skill, "SKILL.md"), "# Trusted fixture\n");
				const handle = await startRun({
					...f.options,
					commitIdentity: {
						name: "Settings fallback",
						email: "fallback@example.invalid",
					},
					launcher: (_command, args, options) => {
						launched = options;
						const home = String(options.env?.HOME);
						for (const path of [
							"",
							".omp",
							".omp/agent",
							".claude",
							".claude/skills",
							".claude/skills/fixture",
							".config",
							".config/gh",
							".config/git",
						]) {
							const mode = statSync(join(home, path)).mode;
							expect(mode & 0o055).toBe(0o055);
							expect(mode & 0o022).toBe(0);
						}
						for (const path of [".gitconfig", ".omp/agent/config.yml"])
							expect(statSync(join(home, path)).mode & 0o444).toBe(0o444);
						scratch = String(options.env?.TMPDIR);
						const overlays = configOverlayPaths(args).filter((path) =>
							path.startsWith(dirname(String(options.env?.HOME))),
						);
						expect(overlays.length).toBeGreaterThan(0);
						runtime = dirname(overlays[0]!);
						expect(existsSync(runMarkerPath(scratch))).toBe(true);
						expect(existsSync(runMarkerPath(runtime))).toBe(true);
						return spawn(
							"/bin/sh",
							[
								"-c",
								`
set -eu
	test -r "$HOME/.omp/agent/config.yml"
	test -r "$HOME/.claude/skills/fixture/SKILL.md"
printf probe > "$TMPDIR/merge-probe"
printf probe > "$XDG_CACHE_HOME/merge-probe"
printf probe > "$MERGE_TEST_SESSIONS/merge-probe"
	"$MERGE_TEST_BUN" -e '
import { Database } from "bun:sqlite";
import { existsSync, realpathSync } from "node:fs";
const path = process.env.PI_CODING_AGENT_DIR + "/agent.db";
const db = new Database(path);
if (db.query("SELECT value FROM merge_fixture").get().value !== "trusted board store") throw new Error("trusted snapshot missing");
db.exec("PRAGMA journal_mode=WAL");
db.query("INSERT INTO merge_fixture VALUES (?)").run("child write");
if (!existsSync(realpathSync(path) + "-wal")) throw new Error("state WAL missing");
if (existsSync(path + "-wal")) throw new Error("WAL crossed config boundary");
db.close();
'
test -w "$OTTR_TMP_ROOT"
for config in "$@"; do test -r "$config"; done
printf '{"type":"agent_end","isTerminal":true,"messages":[{"role":"assistant","content":[{"type":"text","text":"uid=%s gid=%s name=%s email=%s"}]}]}\\n' "$(id -u)" "$(id -g)" "$GIT_AUTHOR_NAME" "$GIT_AUTHOR_EMAIL"
`,
								"merge-probe",
								...overlays,
							],
							{
								...options,
								env: {
									...options.env,
									MERGE_TEST_SESSIONS: f.sessionDir,
									MERGE_TEST_BUN: process.execPath,
								},
							},
						);
					},
				});
				const result = await handle.done;
				expect(result.exitCode).toBe(0);
				expect(launched?.uid).toBe(ids.uid);
				expect(launched?.gid).toBe(ids.gid);
				expect(launched?.uid).not.toBe(0);
				expect(result.finalText).toBe(
					`uid=${ids.uid} gid=${ids.gid} name=Configured Merge email=configured@example.invalid`,
				);
				expect(launched?.env?.HOME).toBe(join(runtime, "home"));
				expect(launched?.env?.OTTR_TMP_ROOT).toBe("/tmp");
				// A root board keeps the git dir server-owned (main-checkout-guard.md).
				expect(statSync(join(f.cwd, ".git")).uid).toBe(
					process.geteuid?.() === 0 ? 0 : ids.uid,
				);
				expect(readFileSync(join(f.sessionDir, "merge-probe"), "utf8")).toBe(
					"probe",
				);
				expect(existsSync(scratch)).toBe(false);
				expect(existsSync(runtime)).toBe(false);
				expect(existsSync(runMarkerPath(scratch))).toBe(false);
				expect(existsSync(runMarkerPath(runtime))).toBe(false);
				expect(statSync(f.boardHome).mode & 0o777).toBe(0o700);
				expect(statSync(f.privateStore).mode & 0o777).toBe(0o600);
			} finally {
				process.umask(previousUmask);
				f.cleanup();
			}
		},
	);

	identityTest(
		"an already-project-owned checkout keeps its configured Git identity",
		async () => {
			const f = fixture();
			chownSync(f.cwd, ids.uid, ids.gid);
			chownSync(join(f.cwd, ".git"), ids.uid, ids.gid);
			const child = fakeChild();
			let launch: SpawnOptions | undefined;
			try {
				const handle = await startRun({
					...f.options,
					launcher: (_command, _args, options) => {
						launch = options;
						return child;
					},
				});
				expect(launch?.env?.GIT_AUTHOR_NAME).toBe("Configured Merge");
				expect(launch?.env?.GIT_AUTHOR_EMAIL).toBe(
					"configured@example.invalid",
				);
				expect(launch?.env?.GIT_CONFIG_GLOBAL).toBeUndefined();
				child.emit("close", 0);
				await handle.done;
			} finally {
				f.cleanup();
			}
		},
	);

	identityTest(
		"configured Git identity values survive the merge boundary",
		async () => {
			const f = fixture();
			const text = fc
				.array(fc.constantFrom("a", "Z", "0", "-", "_", "."), {
					minLength: 1,
					maxLength: 24,
				})
				.map((letters) => letters.join(""));
			try {
				await fc.assert(
					fc.asyncProperty(text, text, async (name, address) => {
						const expectedName = `Merge ${name}`;
						const expectedEmail = `${address}@example.invalid`;
						// Write the global config INI directly: spawning `git config`
						// twice per property run costs two subprocess starts on a
						// machine whose steady load turns each into tens of ms, and
						// the test's subject is the identity values, not the config
						// tool. The generated strings draw from an INI-safe charset.
						writeFileSync(
							f.options.env.GIT_CONFIG_GLOBAL,
							`[user]\n\tname = ${expectedName}\n\temail = ${expectedEmail}\n`,
						);
						const child = fakeChild();
						let launch: SpawnOptions | undefined;
						const handle = await startRun({
							...f.options,
							launcher: (_command, _args, options) => {
								launch = options;
								return child;
							},
						});
						try {
							expect(launch?.env?.GIT_AUTHOR_NAME).toBe(expectedName);
							expect(launch?.env?.GIT_COMMITTER_NAME).toBe(expectedName);
							expect(launch?.env?.GIT_AUTHOR_EMAIL).toBe(expectedEmail);
							expect(launch?.env?.GIT_COMMITTER_EMAIL).toBe(expectedEmail);
							expect(launch?.env?.GIT_CONFIG_GLOBAL).toBeUndefined();
						} finally {
							child.emit("close", 0);
							await handle.done;
						}
					}),
					// OTTR-1383: settle before bun's own per-test ceiling can fire
					// mid-run. A timed-out body keeps running while bun starts the
					// next test; that test's fixture then overwrites
					// process.env.OTTR_BOARD_OMP_HOME, prepareLocalMerge reads it
					// live, and trustedMergeSource rejects the crossed pair as an
					// escape — that late unhandled rejection failed full-suite
					// runs. Measured pace: 200 runs in 75s isolated (load 18),
					// 137 runs in 120s in-suite under sibling load 15-42, so the
					// gate's full 200 runs fit the 240s budget in the load band
					// this host normally sees. failOnInterrupt keeps an incomplete
					// check loud: an interrupted property fails the test, it can
					// never pass on a shed run.
					{
						plugins: [
							fc.interruptAfterTimeLimit(240_000, { failOnInterrupt: true }),
						],
					},
				);
			} finally {
				f.cleanup();
			}
		},
		// Ceiling = budget plus headroom for one in-flight run, so the timeout
		// stays a backstop instead of the normal stop path.
		300_000,
	);

	identityTest(
		"planted Git metadata refuses prep and launches no child",
		async () => {
			const f = fixture();
			const outside = join(f.root, "outside");
			mkdirSync(outside, { mode: 0o700 });
			execFileSync("git", ["init", "-q", outside], { env: fixtureGitEnv() });
			const outsideGit = join(outside, ".git");
			const before = statSync(outsideGit);
			rmSync(join(f.cwd, ".git"), { recursive: true });
			symlinkSync(outsideGit, join(f.cwd, ".git"));
			let launches = 0;
			try {
				await expect(
					startRun({
						...f.options,
						launcher: () => {
							launches++;
							return fakeChild();
						},
					}),
				).rejects.toThrow("refusing planted entry");
				expect(launches).toBe(0);
				expect(statSync(outsideGit).uid).toBe(before.uid);
				expect(statSync(outsideGit).mode).toBe(before.mode);
			} finally {
				f.cleanup();
			}
		},
	);

	identityTest(
		"failed cache prep names its root and launches no child",
		async () => {
			const f = fixture();
			const layer = join(f.boardHome, ".alate", "layers", "merge-cache-fault");
			mkdirSync(join(layer, ".omp", "agent"), { recursive: true });
			writeFileSync(
				join(layer, ".omp", "agent", "config.yml"),
				"model: fixture\n",
			);
			symlinkSync(layer, join(f.boardHome, ".alate", "current"));
			const cache = join(f.homesRoot, project, "cache");
			mkdirSync(dirname(cache), { recursive: true });
			writeFileSync(cache, "not a cache directory");
			let launches = 0;
			try {
				await expect(
					startRun({
						...f.options,
						launcher: () => {
							launches++;
							return fakeChild();
						},
					}),
				).rejects.toThrow(`merge turn cache preparation failed: ${cache}`);
				expect(launches).toBe(0);
				expect(readLayerUse(f.boardHome)).toEqual([]);
				expect(
					existsSync(
						join(f.homesRoot, project, "layers", "merge-cache-fault.inuse"),
					),
				).toBe(false);
			} finally {
				f.cleanup();
			}
		},
	);

	identityTest(
		"a pinned merge holds the private board layer and fresh config until settle",
		async () => {
			const f = fixture();
			const layer = join(f.boardHome, ".alate", "layers", "merge-A");
			mkdirSync(join(layer, ".omp", "agent"), { recursive: true });
			writeFileSync(
				join(layer, ".omp", "agent", "config.yml"),
				"model: fixture\n",
			);
			symlinkSync(layer, join(f.boardHome, ".alate", "current"));
			const child = fakeChild();
			let launch: SpawnOptions | undefined;
			try {
				const handle = await startRun({
					...f.options,
					launcher: (_command, _args, options) => {
						launch = options;
						return child;
					},
				});
				const copy = String(launch?.env?.HOME);
				const copyMarker = runMarkerPath(dirname(copy));
				expect(launch?.uid).toBe(ids.uid);
				expect(copy).toContain("run-merge-config-");
				expect(copy).not.toBe(join(f.homesRoot, project, "layers", "merge-A"));
				expect(launch?.env?.PI_CODING_AGENT_DIR).toBe(
					join(copy, ".omp", "agent"),
				);
				expect(readLayerUse(f.boardHome)).toEqual([
					{ id: "merge-A", since: expect.any(Number) },
				]);
				expect(existsSync(copyMarker)).toBe(true);
				child.emit("close", 0);
				await handle.done;
				expect(readLayerUse(f.boardHome)).toEqual([]);
				expect(existsSync(copyMarker)).toBe(false);
			} finally {
				f.cleanup();
			}
		},
	);

	identityTest(
		"a private board alias remains a trusted configuration source",
		async () => {
			const f = fixture();
			const alias = join(f.root, "board-alias");
			symlinkSync(f.boardHome, alias);
			process.env.OTTR_BOARD_OMP_HOME = alias;
			const child = fakeChild();
			try {
				const handle = await startRun({
					...f.options,
					launcher: () => child,
				});
				expect(statSync(f.boardHome).mode & 0o777).toBe(0o700);
				expect(statSync(f.privateStore).mode & 0o777).toBe(0o600);
				child.emit("close", 0);
				await handle.done;
			} finally {
				f.cleanup();
			}
		},
	);

	for (const control of ["other local kind", "non-root merge"] as const) {
		test.skipIf(process.platform !== "linux")(
			`${control} retains the local process identity`,
			async () => {
				const f = fixture();
				const nonRoot =
					control === "non-root merge"
						? jest.spyOn(process, "getuid").mockReturnValue(1000)
						: null;
				const child = fakeChild();
				let launch: SpawnOptions | undefined;
				try {
					const handle = await startRun({
						...f.options,
						localMerge:
							control === "non-root merge" ? f.options.localMerge : undefined,
						memoryConfigPath: null,
						launcher: (_command, _args, options) => {
							launch = options;
							return child;
						},
					});
					expect(launch?.uid).toBeUndefined();
					expect(launch?.gid).toBeUndefined();
					expect(launch?.env?.HOME).toBe(f.boardHome);
					expect(
						readFileSync(f.options.localMerge.provisionPaths.passwd, "utf8"),
					).toBe("");
					child.emit("close", 0);
					await handle.done;
				} finally {
					nonRoot?.mockRestore();
					f.cleanup();
				}
			},
		);
	}

	identityTest(
		"a spawn throw removes scratch and runtime configs",
		async () => {
			const f = fixture();
			let scratch = "";
			let runtime = "";
			for (const name of [".env", ".env.local"])
				writeFileSync(join(f.cwd, name), "PI_CONFIG_FILES=project-plant.yml\n");
			try {
				await expect(
					startRun({
						...f.options,
						launcher: (_command, args, options) => {
							for (const name of [".env", ".env.local"])
								expect(existsSync(join(f.cwd, name))).toBe(false);
							scratch = String(options.env?.TMPDIR);
							runtime = dirname(
								configOverlayPaths(args).find((path) =>
									path.startsWith(dirname(String(options.env?.HOME))),
								)!,
							);
							throw new Error("fixture spawn failure");
						},
					}),
				).rejects.toThrow("fixture spawn failure");
				expect(scratch).not.toBe("");
				expect(runtime).not.toBe("");
				expect(existsSync(scratch)).toBe(false);
				expect(existsSync(runtime)).toBe(false);
				expect(existsSync(runMarkerPath(scratch))).toBe(false);
				for (const name of [".env", ".env.local"])
					expect(readFileSync(join(f.cwd, name), "utf8")).toBe(
						"PI_CONFIG_FILES=project-plant.yml\n",
					);
			} finally {
				f.cleanup();
			}
		},
	);

	rootTest(
		"the real dropped child cannot read the private board store",
		async () => {
			const f = fixture();
			try {
				// Root proves the file exists and is readable before the child tests denial.
				expect(readFileSync(f.privateStore, "utf8")).toBe(
					"private fixture store",
				);
				const handle = await startRun({
					...f.options,
					launcher: (_command, _args, options) =>
						spawn(
							"/bin/sh",
							[
								"-c",
								`
set -eu
	test -r "$PI_CODING_AGENT_DIR/agent.db"
	if printf plant > "$HOME/plant" 2>/dev/null; then exit 92; fi
	if printf plant > "$PI_CODING_AGENT_DIR/config.yml" 2>/dev/null; then exit 93; fi
if cat "$MERGE_PRIVATE_STORE" >/dev/null 2>&1; then exit 91; fi
printf '{"type":"agent_end","isTerminal":true,"messages":[{"role":"assistant","content":[{"type":"text","text":"private store denied"}]}]}\\n'
`,
							],
							{
								...options,
								env: { ...options.env, MERGE_PRIVATE_STORE: f.privateStore },
							},
						),
				});
				const result = await handle.done;
				expect(result.exitCode).toBe(0);
				expect(result.finalText).toBe("private store denied");
			} finally {
				f.cleanup();
			}
		},
	);
});

// OTTR-1406 blocker 7 regression: the mirror wiring must run AFTER
// prepareMergeHome and target the effective merge home (env.HOME, which
// prepareMergeHome replaces, with GRADLE_USER_HOME inside it) — not the raw
// turn home it used to write before the fix.
identityTest(
	"mirror wiring lands in the effective merge home, not the raw turn home",
	async () => {
		const f = fixture();
		const listen = () =>
			new Promise<number>((resolve) => {
				const server = createServer((socket) => socket.destroy());
				server.listen(0, "127.0.0.1", () =>
					resolve((server.address() as AddressInfo).port),
				);
			});
		const npmPort = await listen();
		const mavenPort = await listen();
		const dataDir = mkdtempSync("/tmp/ottr-merge-mirror-data-");
		mkdirSync(join(dataDir, "_mirror"), { recursive: true });
		writeFileSync(
			join(dataDir, "_mirror", "ca.pem"),
			"-----BEGIN CERTIFICATE-----\nZml4dHVyZQ==\n-----END CERTIFICATE-----\n",
		);
		const previousDataDir = process.env.OTTR_DATA_DIR;
		process.env.OTTR_DATA_DIR = dataDir;
		setMirrorProbeForTests((host, port, timeoutMs) =>
			defaultProbe(
				"127.0.0.1",
				host === MIRROR_NPM_SERVICE
					? npmPort
					: host === MAVEN_SERVICE
						? mavenPort
						: port,
				timeoutMs,
			),
		);
		try {
			const env: Record<string, string | undefined> = { ...f.options.env };
			// Production turns carry no HOME here: prepareMergeHome sets it to
			// the runtime merge home, and trustedMergeSource rejects the
			// daemon's own home if one leaked in.
			delete env.HOME;
			const prepared = await prepareLocalMerge(
				f.options.localMerge,
				project,
				f.cwd,
				f.sessionDir,
				env,
				null,
			);
			const effectiveHome = String(env.HOME);
			// prepareMergeHome replaced HOME with the runtime merge home.
			expect(effectiveHome).not.toBe(join(f.homesRoot, project, "home"));
			expect(
				existsSync(
					join(effectiveHome, ".gradle", "init.d", "zz-ottr-mirror.gradle"),
				),
			).toBe(true);
			expect(existsSync(join(effectiveHome, ".m2", "settings.xml"))).toBe(true);
			// The raw turn home (the old, wrong target) stays free of wiring files.
			expect(
				existsSync(join(f.homesRoot, project, "home", ".gradle", "init.d")),
			).toBe(false);
			expect(
				existsSync(join(f.homesRoot, project, "home", ".m2", "settings.xml")),
			).toBe(false);
			prepared.release();
		} finally {
			setMirrorProbeForTests(null);
			resetMirrorProbeCache();
			if (previousDataDir === undefined) delete process.env.OTTR_DATA_DIR;
			else process.env.OTTR_DATA_DIR = previousDataDir;
			f.cleanup();
		}
	},
);

// OTTR-1419 blocker 19 regression: the merge turn's npm installs (fresh
// worktrees) must reach the mirror, or a public npm outage blocks merge turns
// despite a populated mirror. The pin is container-wide and bun loads its
// trust store once at boot (measured), so the gate requires the daemon env to
// name the CA path AND the boot snapshot (src/server.ts) to still match the
// live CA bytes; the pin registers its refcount before the wiring writes it,
// and the last release strips it again.
const FIXTURE_MIRROR_CA =
	"-----BEGIN CERTIFICATE-----\nZml4dHVyZQ==\n-----END CERTIFICATE-----\n";
const ROTATED_MIRROR_CA =
	"-----BEGIN CERTIFICATE-----\ncm90YXRlZCBieXRlcw==\n-----END CERTIFICATE-----\n";

function listenEphemeralPort(): Promise<number> {
	return new Promise((resolve) => {
		const server = createServer((socket) => socket.destroy());
		server.listen(0, "127.0.0.1", () =>
			resolve((server.address() as AddressInfo).port),
		);
	});
}

/** Positive probe on the compose service names, a live system-bundle seam. */
async function pinFixture() {
	const npmPort = await listenEphemeralPort();
	const mavenPort = await listenEphemeralPort();
	const dataDir = mkdtempSync("/tmp/ottr-merge-pin-data-");
	const caPath = join(dataDir, "_mirror", "ca.pem");
	mkdirSync(dirname(caPath), { recursive: true });
	writeFileSync(caPath, FIXTURE_MIRROR_CA);
	const hostsDir = mkdtempSync("/tmp/ottr-merge-pin-hosts-");
	const hostsPath = join(hostsDir, "hosts");
	const foreignHosts = "127.0.0.1 localhost\n";
	writeFileSync(hostsPath, foreignHosts);
	const bundleDir = mkdtempSync("/tmp/ottr-merge-pin-bundle-");
	const systemCaPath = join(bundleDir, "ca-certificates.crt");
	writeFileSync(systemCaPath, "EXISTING SYSTEM ROOT\n");
	const previousDataDir = process.env.OTTR_DATA_DIR;
	process.env.OTTR_DATA_DIR = dataDir;
	setMirrorProbeForTests((host, port, timeoutMs) =>
		defaultProbe(
			"127.0.0.1",
			host === MIRROR_NPM_SERVICE
				? npmPort
				: host === MAVEN_SERVICE
					? mavenPort
					: port,
			timeoutMs,
		),
	);
	// A fresh boot: the daemon's trust store takes the CA as it stands now.
	// First capture wins, so the seam forgets the previous boot first.
	resetBootMirrorCaForTests();
	snapshotBootMirrorCa();
	return {
		npmPort,
		mavenPort,
		hostsPath,
		foreignHosts,
		systemCaPath,
		/** The rotation step the runbook names, without the server restart. */
		rotateCa(text: string): void {
			writeFileSync(caPath, text);
		},
		restore: () => {
			setMirrorProbeForTests(null);
			resetMirrorProbeCache();
			setMergeNpmHostsPathForTests(null);
			resetBootMirrorCaForTests();
			if (previousDataDir === undefined) delete process.env.OTTR_DATA_DIR;
			else process.env.OTTR_DATA_DIR = previousDataDir;
			rmSync(hostsDir, { recursive: true, force: true });
			rmSync(bundleDir, { recursive: true, force: true });
			rmSync(dataDir, { recursive: true, force: true });
		},
	};
}

const pinnedHosts = (foreign: string): string =>
	`${foreign}${HOSTS_BEGIN}\n127.0.0.1 ${MIRROR_NPM_HOSTNAME}\n${HOSTS_END}\n`;

function gateEnv(f: ReturnType<typeof fixture>) {
	const env: Record<string, string | undefined> = { ...f.options.env };
	// Production turns carry no HOME here (see the blocker 7 test above).
	delete env.HOME;
	// The compose server boots with the mirror CA path; the gate reads it.
	env.NODE_EXTRA_CA_CERTS = mirrorCaPath();
	return env;
}

identityTest(
	"merge prep pins npm when the daemon boot-trusts the mirror CA",
	async () => {
		const f = fixture();
		const p = await pinFixture();
		// No request seam: the pin target is the test override, so this runs
		// the production gate itself (env name plus boot-CA bytes). A gate
		// that stayed false would leave the file un-pinned and fail this test.
		setMergeNpmHostsPathForTests(p.hostsPath);
		let prepared: PreparedLocalMerge | null = null;
		try {
			const env = gateEnv(f);
			prepared = await prepareLocalMerge(
				{ ...f.options.localMerge, systemCaPath: p.systemCaPath },
				project,
				f.cwd,
				f.sessionDir,
				env,
				null,
			);
			const effectiveHome = String(env.HOME);
			expect(readFileSync(p.hostsPath, "utf8")).toBe(
				pinnedHosts(p.foreignHosts),
			);
			// The daemon's foreign NODE_EXTRA_CA_CERTS merges into the per-turn
			// CA file: the mirror CA and the daemon's own CA both stay. Here
			// the foreign value names the mirror CA itself, so its bytes land
			// twice. The ?? only narrows for tsc; the toBe above fails on
			// undefined.
			const caFile = env.NODE_EXTRA_CA_CERTS ?? "";
			expect(caFile).toBe(join(effectiveHome, ".ottr-mirror", "ca.pem"));
			const mergedCa = readFileSync(caFile, "utf8");
			expect(mergedCa.match(/-----BEGIN CERTIFICATE-----/g)).toHaveLength(2);
			// The server's system bundle gains the mirror CA for fresh consumers.
			expect(readFileSync(p.systemCaPath, "utf8")).toContain(SYSTEM_CA_BEGIN);
			// Gradle and Maven keep wiring beside the npm pin.
			expect(
				existsSync(
					join(effectiveHome, ".gradle", "init.d", "zz-ottr-mirror.gradle"),
				),
			).toBe(true);
			expect(existsSync(join(effectiveHome, ".m2", "settings.xml"))).toBe(true);
			// The last merge's release strips the pin again: the daemon resolves
			// the public registry directly between merges.
			prepared.release();
			prepared = null;
			expect(readFileSync(p.hostsPath, "utf8")).toBe(p.foreignHosts);
		} finally {
			prepared?.release();
			p.restore();
			f.cleanup();
		}
	},
);

identityTest(
	"merge prep keeps npm on the direct path when the boot env lacks the mirror CA",
	async () => {
		const f = fixture();
		const p = await pinFixture();
		try {
			const env: Record<string, string | undefined> = { ...f.options.env };
			delete env.HOME;
			// The boot env must lack the mirror CA; fixtureGitEnv copies the host's ambient one.
			delete env.NODE_EXTRA_CA_CERTS;
			const prepared = await prepareLocalMerge(
				{ ...f.options.localMerge, systemCaPath: p.systemCaPath },
				project,
				f.cwd,
				f.sessionDir,
				env,
				null,
			);
			const effectiveHome = String(env.HOME);
			// The gate holds: no pin, no env, no CA copy, no bundle write, even
			// with the mirror live — the daemon never booted trusting its CA.
			expect(env.NODE_EXTRA_CA_CERTS).toBeUndefined();
			expect(existsSync(join(effectiveHome, ".ottr-mirror"))).toBe(false);
			expect(readFileSync(p.hostsPath, "utf8")).toBe(p.foreignHosts);
			expect(readFileSync(p.systemCaPath, "utf8")).toBe(
				"EXISTING SYSTEM ROOT\n",
			);
			// Gradle and Maven still wire.
			expect(
				existsSync(
					join(effectiveHome, ".gradle", "init.d", "zz-ottr-mirror.gradle"),
				),
			).toBe(true);
			expect(existsSync(join(effectiveHome, ".m2", "settings.xml"))).toBe(true);
			prepared.release();
		} finally {
			p.restore();
			f.cleanup();
		}
	},
);

identityTest(
	"a rotated CA without a server restart refuses the npm pin until the restart",
	async () => {
		const f = fixture();
		const p = await pinFixture();
		// pinFixture took the boot snapshot of the original CA; the runbook's
		// rotation then replaces the file. The gate must compare bytes, not
		// paths: the daemon still trusts the old certificate.
		p.rotateCa(ROTATED_MIRROR_CA);
		let prepared: PreparedLocalMerge | null = null;
		try {
			const env = gateEnv(f);
			prepared = await prepareLocalMerge(
				{ ...f.options.localMerge, systemCaPath: p.systemCaPath },
				project,
				f.cwd,
				f.sessionDir,
				env,
				null,
			);
			const effectiveHome = String(env.HOME);
			expect(readFileSync(p.hostsPath, "utf8")).toBe(p.foreignHosts);
			// npm stayed entirely unwired: the env keeps the daemon's value.
			expect(env.NODE_EXTRA_CA_CERTS).toBe(mirrorCaPath());
			expect(existsSync(join(effectiveHome, ".ottr-mirror"))).toBe(false);
			expect(readFileSync(p.systemCaPath, "utf8")).toBe(
				"EXISTING SYSTEM ROOT\n",
			);
			expect(
				existsSync(
					join(effectiveHome, ".gradle", "init.d", "zz-ottr-mirror.gradle"),
				),
			).toBe(true);
			prepared.release();
			prepared = null;
			// The runbook's server restart: a fresh boot forgets the old
			// snapshot and captures the live (rotated) CA, and the next merge
			// pins again.
			resetBootMirrorCaForTests();
			snapshotBootMirrorCa();
			setMergeNpmHostsPathForTests(p.hostsPath);
			const env2 = gateEnv(f);
			prepared = await prepareLocalMerge(
				{ ...f.options.localMerge, systemCaPath: p.systemCaPath },
				project,
				f.cwd,
				f.sessionDir,
				env2,
				null,
			);
			expect(readFileSync(p.hostsPath, "utf8")).toBe(
				pinnedHosts(p.foreignHosts),
			);
			prepared.release();
			prepared = null;
			expect(readFileSync(p.hostsPath, "utf8")).toBe(p.foreignHosts);
		} finally {
			prepared?.release();
			p.restore();
			f.cleanup();
		}
	},
);

identityTest(
	"the npm pin outlives one of two live merges and strips at the last release",
	async () => {
		const f = fixture();
		const p = await pinFixture();
		const sessionDir2 = join(f.root, "data", project, "sessions-2");
		setMergeNpmHostsPathForTests(p.hostsPath);
		let prepared1: PreparedLocalMerge | null = null;
		let prepared2: PreparedLocalMerge | null = null;
		try {
			prepared1 = await prepareLocalMerge(
				{ ...f.options.localMerge, systemCaPath: p.systemCaPath },
				project,
				f.cwd,
				f.sessionDir,
				gateEnv(f),
				null,
			);
			prepared2 = await prepareLocalMerge(
				{ ...f.options.localMerge, systemCaPath: p.systemCaPath },
				project,
				f.cwd,
				sessionDir2,
				gateEnv(f),
				null,
			);
			expect(readFileSync(p.hostsPath, "utf8")).toBe(
				pinnedHosts(p.foreignHosts),
			);
			// A parallel merge never loses the pin mid-turn.
			prepared1.release();
			prepared1 = null;
			expect(readFileSync(p.hostsPath, "utf8")).toBe(
				pinnedHosts(p.foreignHosts),
			);
			prepared2.release();
			prepared2 = null;
			expect(readFileSync(p.hostsPath, "utf8")).toBe(p.foreignHosts);
		} finally {
			prepared1?.release();
			prepared2?.release();
			p.restore();
			f.cleanup();
		}
	},
);

identityTest(
	"a release during the wiring await cannot strip the next merge's fresh pin",
	async () => {
		const f = fixture();
		const p = await pinFixture();
		const sessionDir2 = join(f.root, "data", project, "sessions-2");
		setMergeNpmHostsPathForTests(p.hostsPath);
		let preparedA: PreparedLocalMerge | null = null;
		let preparedB: PreparedLocalMerge | null = null;
		try {
			preparedA = await prepareLocalMerge(
				{ ...f.options.localMerge, systemCaPath: p.systemCaPath },
				project,
				f.cwd,
				f.sessionDir,
				gateEnv(f),
				null,
			);
			// Merge B parks inside applyMirrorWiring: its npm write lands, then
			// the Maven probe waits on this gate. The npm-probe signal proves B
			// passed its reservation push (it precedes the probe call), so the
			// wait below is ordering, not a timing guess.
			const mavenGate = Promise.withResolvers<void>();
			const npmProbeCalled = Promise.withResolvers<void>();
			setMirrorProbeForTests((host, port, timeoutMs) => {
				const mapped =
					host === MIRROR_NPM_SERVICE
						? p.npmPort
						: host === MAVEN_SERVICE
							? p.mavenPort
							: port;
				if (host === MIRROR_NPM_SERVICE) {
					npmProbeCalled.resolve();
					return defaultProbe("127.0.0.1", mapped, timeoutMs);
				}
				return mavenGate.promise.then(() =>
					defaultProbe("127.0.0.1", mapped, timeoutMs),
				);
			});
			const pendingB = prepareLocalMerge(
				{ ...f.options.localMerge, systemCaPath: p.systemCaPath },
				project,
				f.cwd,
				sessionDir2,
				gateEnv(f),
				null,
			);
			await npmProbeCalled.promise;
			// A finishes while B is parked at the Maven probe: B's reservation
			// must keep the pin A would otherwise strip.
			preparedA.release();
			preparedA = null;
			expect(readFileSync(p.hostsPath, "utf8")).toBe(
				pinnedHosts(p.foreignHosts),
			);
			mavenGate.resolve();
			preparedB = await pendingB;
			expect(readFileSync(p.hostsPath, "utf8")).toBe(
				pinnedHosts(p.foreignHosts),
			);
			preparedB.release();
			preparedB = null;
			expect(readFileSync(p.hostsPath, "utf8")).toBe(p.foreignHosts);
		} finally {
			preparedA?.release();
			preparedB?.release();
			p.restore();
			f.cleanup();
		}
	},
);

identityTest(
	"a wiring failure after the npm write strips the pin",
	async () => {
		const f = fixture();
		const p = await pinFixture();
		setMergeNpmHostsPathForTests(p.hostsPath);
		try {
			// The npm side wires (pin written), then the Maven probe throws —
			// the preparation fails and the release must undo the pin.
			setMirrorProbeForTests((host, port, timeoutMs) => {
				if (host === MAVEN_SERVICE)
					return Promise.reject(new Error("maven probe exploded"));
				return defaultProbe(
					"127.0.0.1",
					host === MIRROR_NPM_SERVICE ? p.npmPort : port,
					timeoutMs,
				);
			});
			await expect(
				prepareLocalMerge(
					{ ...f.options.localMerge, systemCaPath: p.systemCaPath },
					project,
					f.cwd,
					f.sessionDir,
					gateEnv(f),
					null,
				),
			).rejects.toThrow("maven probe exploded");
			expect(readFileSync(p.hostsPath, "utf8")).toBe(p.foreignHosts);
		} finally {
			p.restore();
			f.cleanup();
		}
	},
);

identityTest(
	"a rotation landing inside the wiring await refuses the pin at the write",
	async () => {
		const f = fixture();
		const p = await pinFixture();
		setMergeNpmHostsPathForTests(p.hostsPath);
		try {
			// The gate reads the CA file before the probe; the probe itself
			// rotates the CA, so the pin write would see different bytes.
			setMirrorProbeForTests((host, port, timeoutMs) => {
				if (host === MIRROR_NPM_SERVICE) {
					p.rotateCa(ROTATED_MIRROR_CA);
					return defaultProbe("127.0.0.1", p.npmPort, timeoutMs);
				}
				return defaultProbe(
					"127.0.0.1",
					host === MAVEN_SERVICE ? p.mavenPort : port,
					timeoutMs,
				);
			});
			const env = gateEnv(f);
			const prepared = await prepareLocalMerge(
				{ ...f.options.localMerge, systemCaPath: p.systemCaPath },
				project,
				f.cwd,
				f.sessionDir,
				env,
				null,
			);
			const effectiveHome = String(env.HOME);
			// The write-point trust check refuses: no pin, no env change, no
			// CA copy, no bundle write — the daemon keeps the direct path.
			expect(readFileSync(p.hostsPath, "utf8")).toBe(p.foreignHosts);
			expect(env.NODE_EXTRA_CA_CERTS).toBe(mirrorCaPath());
			expect(existsSync(join(effectiveHome, ".ottr-mirror"))).toBe(false);
			expect(readFileSync(p.systemCaPath, "utf8")).toBe(
				"EXISTING SYSTEM ROOT\n",
			);
			// Gradle and Maven still wire.
			expect(
				existsSync(
					join(effectiveHome, ".gradle", "init.d", "zz-ottr-mirror.gradle"),
				),
			).toBe(true);
			prepared.release();
		} finally {
			p.restore();
			f.cleanup();
		}
	},
);

test("the gate answers from the boot snapshot without any initializer call", async () => {
	// Behavioral, not textual: a fresh process imports the mirror module and
	// calls the gate directly, with no snapshotBootMirrorCa call. Module
	// evaluation must have initialized the snapshot, or the gate refuses
	// here (exit 1) — this detects an absent snapshot no matter where or
	// whether a boot call site remains. The import below is dynamic because
	// it must run inside the spawned subprocess, not in this test process:
	// this test intentionally exercises the module-loading boundary.
	const dataDir = mkdtempSync("/tmp/ottr-mirror-boot-");
	mkdirSync(join(dataDir, "_mirror"), { recursive: true });
	writeFileSync(join(dataDir, "_mirror", "ca.pem"), FIXTURE_MIRROR_CA);
	try {
		const moduleUrl = JSON.stringify(
			new URL("./mirror.ts", import.meta.url).href,
		);
		const script = `const m = await import(${moduleUrl}); process.exit(m.bootTrustsMirrorCa() ? 0 : 1);`;
		const proc = Bun.spawnSync(["bun", "-e", script], {
			env: { ...Bun.env, OTTR_DATA_DIR: dataDir },
			stdout: "pipe",
			stderr: "pipe",
		});
		expect(proc.exitCode).toBe(0);
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("the boot snapshot never adopts bytes captured after process start", () => {
	// Blocker: the snapshot replaced itself on every call, and a boot call
	// that ran after asynchronous startup adopted a rotated CA as "boot
	// trust" while the daemon still trusted the original certificate — the
	// gate then accepted a pin the daemon cannot verify. First capture
	// wins: a later capture attempt must be a no-op, so the gate keeps
	// refusing the rotated bytes until the process restarts.
	const dataDir = mkdtempSync("/tmp/ottr-mirror-sticky-");
	mkdirSync(join(dataDir, "_mirror"), { recursive: true });
	const caPath = join(dataDir, "_mirror", "ca.pem");
	const previousDataDir = process.env.OTTR_DATA_DIR;
	process.env.OTTR_DATA_DIR = dataDir;
	try {
		writeFileSync(caPath, FIXTURE_MIRROR_CA);
		resetBootMirrorCaForTests();
		snapshotBootMirrorCa();
		expect(bootMirrorCaSnapshot()).toBe(FIXTURE_MIRROR_CA);
		expect(bootTrustsMirrorCa()).toBe(true);
		// The rotation lands between boot points; the runbook's server boot
		// call (or any future re-capture) must not adopt the rotated bytes.
		writeFileSync(caPath, ROTATED_MIRROR_CA);
		snapshotBootMirrorCa();
		expect(bootMirrorCaSnapshot()).toBe(FIXTURE_MIRROR_CA);
		expect(bootTrustsMirrorCa()).toBe(false);
		// A rotation without a server restart keeps npm unwired.
		resetBootMirrorCaForTests();
		snapshotBootMirrorCa();
		expect(bootMirrorCaSnapshot()).toBe(ROTATED_MIRROR_CA);
		expect(bootTrustsMirrorCa()).toBe(true);
	} finally {
		resetBootMirrorCaForTests();
		if (previousDataDir === undefined) delete process.env.OTTR_DATA_DIR;
		else process.env.OTTR_DATA_DIR = previousDataDir;
		rmSync(dataDir, { recursive: true, force: true });
	}
});

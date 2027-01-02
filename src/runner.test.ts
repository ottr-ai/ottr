import { afterAll, describe, expect, mock, test } from "bun:test";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { GATE_SLOT_WAIT } from "./gateSlot.ts";
import type { IdentProbeEnv } from "./gitIdentity.ts";
import { readLayerUse } from "./layers.ts";
import { agentDir } from "./login.ts";
import { pluginSkillsOverlayPath } from "./pluginSkills.ts";
import { deltaReviewPrompt, LOST_SESSION } from "./prompts.ts";
import { deltaRetriesSpentReason } from "./release.ts";
import type { EventState, RunLauncher } from "./runner.ts";
import {
	APPROVAL_REFUSAL,
	appendGitPins,
	applyEvent,
	BACKGROUND_WAIT,
	buildOmpArgs,
	childEnv,
	classify,
	configOverlayPaths,
	createRunSink,
	environmentalCheckFailure,
	findHttp400Rejection,
	hitUsageLimit,
	localRunLayerHome,
	NO_DISCOVERY_CONFIG,
	NO_FETCH_CONFIG,
	newEventState,
	OOM_KILL,
	PACKED_LOCK_NOTE,
	QUOTA_LIMIT,
	RATE_LIMIT_PARK,
	RATE_LIMIT_RETRY,
	rateLimitRetries,
	rateLimitWaitMs,
	rejectedReport,
	renderEvent,
	resumePlan,
	startRun,
	TOKEN_REVOKED,
	usageLimitResetMs,
	vmEnv,
	vmProviders,
	vmRunnerFromEnv,
	WORKER_LOST,
	withoutGitAuth,
	workerFromEnv,
	workerTurnLists,
} from "./runner.ts";
import fc from "./test/properties.ts";
import { uidFixtureDir } from "./test/uidFixture.ts";
import { CARD_ENV_NOTE } from "./tokens.ts";
import { STORE_MOUNT_BLOCKED } from "./turnUid.ts";
import type {
	GitFacts,
	Next,
	Outcome,
	RecordedFinding,
	RunResult,
	TurnKind,
} from "./types.ts";
import { VmTokens } from "./vmTokens.ts";
import {
	lineDropNotice,
	MAX_STREAM_LINE_CHARS,
	serveWorker,
	type VmOutcome,
	WORKER_DONE,
	type WorkerRequest,
} from "./workers.ts";
import { setGitSecrets } from "./worktree.ts";

const result = (over: Partial<RunResult> = {}): RunResult => ({
	exitCode: 0,
	sessionId: "sess-1",
	model: null,
	outcome: null,
	asked: null,
	proposed: null,
	recorded: [],
	approvalRefused: false,
	sawTerminalEnd: true,
	finalText: "",
	killed: false,
	stderrTail: "",
	...over,
});

const git = (over: Partial<GitFacts> = {}): GitFacts => ({
	commitsAhead: 1,
	clean: true,
	integrated: false,
	...over,
});

const outcome = (over: Partial<Outcome> = {}): Outcome => ({
	status: "ready",
	summary: "all good",
	...over,
});

/**
 * Builds a compiled fake omp once per source content, at a fixed hash-keyed temp path,
 * and reuses the exe when it exists. Compiling per load leaked ~100 MB folders into the
 * temp dir on every bun test and every Stryker mutant run (OTTR-524); killed mutant
 * runs never reach afterAll, so deletion cannot be relied on — reuse can. The js and
 * the exe stage under pid-suffixed temp names and rename into place, so parallel
 * test-file loads never race on a half-written build. The folder keeps an ottr- prefix,
 * so worker.ts's hourly sweepTmpDirs ages it out like any other test litter once the
 * source changes and the hash moves on.
 */
const compiledFakeOmp = (
	prefix: string,
	exeName: string,
	source: string,
): string => {
	const dir = join(
		tmpdir(),
		`${prefix}${createHash("sha256").update(source).digest("hex").slice(0, 16)}`,
	);
	const exe = join(dir, exeName);
	if (existsSync(exe)) return exe;
	mkdirSync(dir, { recursive: true });
	const js = join(dir, `${exeName}.js`);
	const jsTmp = `${js}.${process.pid}.tmp`;
	writeFileSync(jsTmp, source);
	renameSync(jsTmp, js);
	// Ends in .exe: on Windows `bun build --compile` appends .exe to any other outfile, and
	// the rename below then finds no file.
	const exeTmp = `${exe}.${process.pid}.tmp.exe`;
	Bun.spawnSync([
		process.execPath,
		"build",
		"--compile",
		js,
		"--outfile",
		exeTmp,
	]);
	renameSync(exeTmp, exe);
	return exe;
};

// A compiled stand-in for worker-dispatched omp. `bun build --compile` alone can take
// seconds under concurrent machine load, so it runs once here, outside every test's
// timeout budget; a compiled exe also boots without bun's per-spawn transpile cost.
const workerOmpSource = `process.stdout.write("ARGV " + JSON.stringify(process.argv.slice(2)) + "\\n");
process.stdout.write(JSON.stringify({ type: "session", id: "sess-worker" }) + "\\n");
process.stdout.write(JSON.stringify({ type: "agent_end", isTerminal: true }) + "\\n");
process.exit(0);`;
const workerOmp = compiledFakeOmp(
	"ottr-worker-omp-",
	"fake-omp.exe",
	workerOmpSource,
);

describe("compiledFakeOmp", () => {
	test("a second load of the same source reuses the compiled exe without recompiling", () => {
		const before = statSync(workerOmp);
		const again = compiledFakeOmp(
			"ottr-worker-omp-",
			"fake-omp.exe",
			workerOmpSource,
		);
		expect(again).toBe(workerOmp);
		// A rebuild would rename a fresh exe over this one: a new inode with a new mtime.
		const after = statSync(again);
		expect(after.ino).toBe(before.ino);
		expect(after.mtimeMs).toBe(before.mtimeMs);
	});
});

describe("childEnv", () => {
	test("carries board coordinates and token; an operator-set OTTR_BOARD_URL wins, an inherited token never does", () => {
		expect(
			childEnv({
				board: {
					url: "http://127.0.0.1:4747",
					token: "boot-token",
					project: "ottr",
					taskId: "t1",
				},
				base: {
					PATH: "/bin",
					OTTR_BOARD_URL: "http://ottr:8080",
					OTTR_BOARD_TOKEN: "parent-board-token",
				},
			}),
		).toEqual({
			PATH: "/bin",
			OTTR_BOARD_URL: "http://ottr:8080",
			OTTR_BOARD_TOKEN: "boot-token",
			OTTR_PROJECT: "ottr",
			OTTR_TASK_ID: "t1",
		});
	});

	test("fills the loopback URL when unset and drops undefined values", () => {
		expect(
			childEnv({
				board: {
					url: "http://127.0.0.1:5747",
					token: "boot-token",
					project: "p",
					taskId: "t2",
				},
				base: { PATH: "/bin", DROP: undefined },
			}),
		).toEqual({
			PATH: "/bin",
			OTTR_BOARD_URL: "http://127.0.0.1:5747",
			OTTR_BOARD_TOKEN: "boot-token",
			OTTR_PROJECT: "p",
			OTTR_TASK_ID: "t2",
		});
	});

	test("carries the run's own sandbox credential; stripBoard strips it (OTTR-1197)", () => {
		const board = {
			url: "http://127.0.0.1:4747",
			token: "boot-token",
			project: "ottr",
			taskId: "t3",
			runToken: "run-token",
		};
		expect(childEnv({ board, base: { PATH: "/bin" } })).toEqual({
			PATH: "/bin",
			OTTR_BOARD_URL: "http://127.0.0.1:4747",
			OTTR_BOARD_TOKEN: "boot-token",
			OTTR_PROJECT: "ottr",
			OTTR_TASK_ID: "t3",
			OTTR_RUN_TOKEN: "run-token",
		});
		// A retro or proposal run: no board coordinates, no credential.
		expect(
			childEnv({ board, stripBoard: true, base: { PATH: "/bin" } }),
		).toEqual({ PATH: "/bin" });
	});

	test("without board or pinned name the env is the inherited base", () => {
		expect(childEnv({ base: { PATH: "/bin" } })).toEqual({ PATH: "/bin" });
	});
	test("strips every HINDSIGHT_* name: a turn never inherits the tenant key or URL", () => {
		expect(
			childEnv({
				base: {
					PATH: "/bin",
					HINDSIGHT_API_URL: "http://hindsight.local:8888",
					HINDSIGHT_API_TOKEN: "tenant-secret",
					HINDSIGHT_SCOPING: "per-project-tagged",
					OTHER: "kept",
				},
			}),
		).toEqual({ PATH: "/bin", OTHER: "kept" });
	});
	test("service quota credentials leave neither ambient nor explicit child environments", () => {
		const saved = process.env.PIXELLAB_API_TOKEN;
		const ambient = crypto.randomUUID();
		const explicit = crypto.randomUUID();
		process.env.PIXELLAB_API_TOKEN = ambient;
		try {
			const base = { PIXELLAB_API_TOKEN: explicit, KEEP_ME: "kept" };
			for (const env of [childEnv({}), childEnv({ base })]) {
				expect(env).not.toHaveProperty("PIXELLAB_API_TOKEN");
				expect(Object.values(env)).not.toContain(ambient);
				expect(Object.values(env)).not.toContain(explicit);
			}
			expect(childEnv({ base })).toEqual({ KEEP_ME: "kept" });
			expect(base.PIXELLAB_API_TOKEN).toBe(explicit);
			expect(process.env.PIXELLAB_API_TOKEN).toBe(ambient);
		} finally {
			if (saved === undefined) delete process.env.PIXELLAB_API_TOKEN;
			else process.env.PIXELLAB_API_TOKEN = saved;
		}
	});

	test("service quota filtering preserves unrelated explicit environment entries", async () => {
		const example = crypto.randomUUID();
		await fc.assert(
			fc.property(
				fc.dictionary(
					fc.stringMatching(/^QUOTA_TEST_[A-Z]{1,8}$/),
					fc.string(),
				),
				fc.record({ secret: fc.uuid(), projectKey: fc.uuid() }),
				(ordinary, { secret, projectKey }) => {
					const kept = { ...ordinary, PIXELLAB_API_KEY: projectKey };
					const base = { ...kept, PIXELLAB_API_TOKEN: secret };
					expect(childEnv({ base })).toEqual(kept);
					expect(base).toEqual({ ...kept, PIXELLAB_API_TOKEN: secret });
				},
			),
			{ examples: [[{}, { secret: example, projectKey: example }]] },
		);
	});
	test("keeps test database variables but never the production URL", async () => {
		await fc.assert(
			fc.property(
				fc.string(),
				fc.string(),
				fc.string(),
				(production, testUrl, required) => {
					expect(
						childEnv({
							base: {
								OTTR_DATABASE_URL: production,
								OTTR_TEST_PG_URL: testUrl,
								OTTR_REQUIRE_PG_TESTS: required,
							},
						}),
					).toEqual({
						OTTR_TEST_PG_URL: testUrl,
						OTTR_REQUIRE_PG_TESTS: required,
					});
				},
			),
		);
	});
	test("drops the board's data dir; a local turn keeps GH_TOKEN for its merge push", () => {
		expect(
			childEnv({
				base: {
					PATH: "/bin",
					OTTR_DATA_DIR: "/data",
					OTTR_SERVER_DATA_DIR: "/app/.tasks/projects",
					OTTR_BACKUP_DIR: "/backup",
					GH_TOKEN: "ghp_x",
				},
			}),
		).toEqual({ PATH: "/bin", GH_TOKEN: "ghp_x" });
	});
	test("strips the worker dispatch credentials; a turn must never hold them", () => {
		expect(
			childEnv({
				base: {
					PATH: "/bin",
					OTTR_WORKER_URLS: "http://w:1",
					OTTR_WORKER_TOKEN: "worker-secret",
					ALATE_API_KEY: "alate-secret",
					GH_TOKEN: "ghp_x",
				},
			}),
		).toEqual({ PATH: "/bin", GH_TOKEN: "ghp_x" });
	});
	test("strips proxy credentials; a proxy URL without userinfo stays byte-identical", () => {
		expect(
			childEnv({
				base: {
					PATH: "/bin",
					HTTP_PROXY: "http://proxy:8080",
					HTTPS_PROXY: "http://user:pass@proxy:8080",
					https_proxy: "http://otherserver:s3cret@proxy:3128",
					ALL_PROXY: "socks5://user:pass@proxy:1080",
					// No scheme:// authority: not a URL the strip can read; unchanged.
					all_proxy: "user:pass@proxy:1080",
					NO_PROXY: "localhost,127.0.0.1",
				},
			}),
		).toEqual({
			PATH: "/bin",
			HTTP_PROXY: "http://proxy:8080",
			HTTPS_PROXY: "http://proxy:8080",
			https_proxy: "http://proxy:3128",
			ALL_PROXY: "socks5://proxy:1080",
			all_proxy: "user:pass@proxy:1080",
			NO_PROXY: "localhost,127.0.0.1",
		});
	});
	test("stripBoard removes the board coordinates (a retro run proposes through the tracker)", () => {
		expect(
			childEnv({
				board: {
					url: "http://127.0.0.1:4747",
					token: "boot-token",
					project: "ottr",
					taskId: "t1",
				},
				base: { PATH: "/bin", OTTR_BOARD_URL: "http://ottr:8080" },
				stripBoard: true,
			}),
		).toEqual({ PATH: "/bin" });
	});
});

describe("buildOmpArgs", () => {
	test("without resumeId", () => {
		expect(
			buildOmpArgs({ sessionDir: "S", extensionPath: "E", resumeId: null }),
		).toEqual([
			"-p",
			"--mode",
			"json",
			"--session-dir",
			"S",
			"--extension",
			"E",
			"--config",
			"run.yml",
			"--no-extensions",
			"--no-lsp",
			"--config",
			NO_DISCOVERY_CONFIG,
		]);
	});

	test("with model", () => {
		expect(
			buildOmpArgs({
				sessionDir: "S",
				extensionPath: "E",
				resumeId: null,
				model: "openai/gpt-5.2",
			}),
		).toEqual([
			"-p",
			"--mode",
			"json",
			"--session-dir",
			"S",
			"--extension",
			"E",
			"--config",
			"run.yml",
			"--model",
			"openai/gpt-5.2",
			"--no-extensions",
			"--no-lsp",
			"--config",
			NO_DISCOVERY_CONFIG,
		]);
	});

	test("the memory overlay rides after NO_DISCOVERY_CONFIG and before images", () => {
		expect(
			buildOmpArgs({
				sessionDir: "S",
				extensionPath: "E",
				resumeId: null,
				images: ["shot.png"],
				memoryConfig: "/data/omp-memory.yml",
			}),
		).toEqual([
			"-p",
			"--mode",
			"json",
			"--session-dir",
			"S",
			"--extension",
			"E",
			"--config",
			"run.yml",
			"--no-extensions",
			"--no-lsp",
			"--config",
			NO_DISCOVERY_CONFIG,
			"--config",
			"/data/omp-memory.yml",
			"@shot.png",
		]);
	});

	test("the plugin-skills overlay rides after NO_DISCOVERY_CONFIG and before the memory overlay", () => {
		expect(
			buildOmpArgs({
				sessionDir: "S",
				extensionPath: "E",
				resumeId: null,
				pluginSkillsConfig: "/data/omp-plugin-skills.yml",
				memoryConfig: "/data/omp-memory.yml",
			}),
		).toEqual([
			"-p",
			"--mode",
			"json",
			"--session-dir",
			"S",
			"--extension",
			"E",
			"--config",
			"run.yml",
			"--no-extensions",
			"--no-lsp",
			"--config",
			NO_DISCOVERY_CONFIG,
			"--config",
			"/data/omp-plugin-skills.yml",
			"--config",
			"/data/omp-memory.yml",
		]);
		// A home with no plugin skills (null) keeps today's argv: no extra --config pair.
		expect(
			buildOmpArgs({ sessionDir: "S", extensionPath: "E", resumeId: null }),
		).not.toContain("/data/omp-plugin-skills.yml");
	});

	test("with resumeId", () => {
		expect(
			buildOmpArgs({ sessionDir: "S", extensionPath: "E", resumeId: "R" }),
		).toEqual([
			"-p",
			"--mode",
			"json",
			"--session-dir",
			"S",
			"--extension",
			"E",
			"--config",
			"run.yml",
			"--resume",
			"R",
			"--no-extensions",
			"--no-lsp",
			"--config",
			NO_DISCOVERY_CONFIG,
		]);
	});

	test("retro flags emit run.yml, --tools, retro config and --skills in that order, before images", () => {
		expect(
			buildOmpArgs({
				sessionDir: "S",
				extensionPath: "E",
				resumeId: null,
				tools: "read,grep,glob,report_outcome,propose_task",
				config: "ext/retro.yml",
				skills: "retro",
				images: ["shot.png"],
			}),
		).toEqual([
			"-p",
			"--mode",
			"json",
			"--session-dir",
			"S",
			"--extension",
			"E",
			"--config",
			"run.yml",
			"--tools",
			"read,grep,glob,report_outcome,propose_task",
			"--only-mcp",
			"ottr-no-mcp",
			"--config",
			"ext/retro.yml",
			"--skills",
			"retro",
			"--no-extensions",
			"--no-lsp",
			"--config",
			NO_DISCOVERY_CONFIG,
			"@shot.png",
		]);
	});

	test("empty or null flag values emit nothing", () => {
		expect(
			buildOmpArgs({
				sessionDir: "S",
				extensionPath: "E",
				resumeId: null,
				tools: "",
				config: null,
				skills: undefined,
			}),
		).toEqual([
			"-p",
			"--mode",
			"json",
			"--session-dir",
			"S",
			"--extension",
			"E",
			"--config",
			"run.yml",
			"--no-extensions",
			"--no-lsp",
			"--config",
			NO_DISCOVERY_CONFIG,
		]);
	});

	test("null extensionPath (a review check run) passes no extension and no run.yml", () => {
		expect(
			buildOmpArgs({
				sessionDir: "S",
				extensionPath: null,
				resumeId: null,
				tools: "read,grep,glob",
				config: "ext/check.yml",
			}),
		).toEqual([
			"-p",
			"--mode",
			"json",
			"--session-dir",
			"S",
			"--tools",
			"read,grep,glob",
			"--only-mcp",
			"ottr-no-mcp",
			"--config",
			"ext/check.yml",
			"--no-extensions",
			"--no-lsp",
			"--config",
			NO_DISCOVERY_CONFIG,
		]);
	});

	test("the guard overlay rides right after the run's config overlay (OTTR-985)", () => {
		expect(
			buildOmpArgs({
				sessionDir: "S",
				extensionPath: null,
				resumeId: null,
				tools: "read,grep,glob",
				config: "ext/check.yml",
				guardConfig: "server/proj/check-guard.yml",
			}).slice(0, 13),
		).toEqual([
			"-p",
			"--mode",
			"json",
			"--session-dir",
			"S",
			"--tools",
			"read,grep,glob",
			"--only-mcp",
			"ottr-no-mcp",
			"--config",
			"ext/check.yml",
			"--config",
			"server/proj/check-guard.yml",
		]);
	});

	test("the read-guard extension rides beside the overlay (OTTR-1793)", () => {
		expect(
			buildOmpArgs({
				sessionDir: "S",
				extensionPath: null,
				resumeId: null,
				tools: "read,grep,glob",
				config: "ext/check.yml",
				guardConfig: "server/proj/check-guard.yml",
				guardExtension: "ext/read-guard.ts",
			}).slice(0, 15),
		).toEqual([
			"-p",
			"--mode",
			"json",
			"--session-dir",
			"S",
			"--tools",
			"read,grep,glob",
			"--only-mcp",
			"ottr-no-mcp",
			"--config",
			"ext/check.yml",
			"--config",
			"server/proj/check-guard.yml",
			"--trusted-extension",
			"ext/read-guard.ts",
		]);
	});

	test("a guarded retro loads the tracker as trusted too (OTTR-1793)", () => {
		// omp refuses `--extension` next to `--trusted-extension`.
		const args = buildOmpArgs({
			sessionDir: "S",
			extensionPath: "ext/tracker.ts",
			resumeId: null,
			guardExtension: "ext/read-guard.ts",
		});
		expect(args).not.toContain("--extension");
		expect(
			args.filter((_, i) => args[i - 1] === "--trusted-extension"),
		).toEqual(["ext/tracker.ts", "ext/read-guard.ts"]);
	});

	test("the no-discovery overlay ships next to the extension", () => {
		// A missing file makes every run die at omp startup, so pin its presence.
		expect(existsSync(NO_DISCOVERY_CONFIG)).toBe(true);
	});

	// Proof the overlays load (Bun.YAML.parse pins only the file's content): the
	// pinned omp itself must report the value. The operator ran it in the image:
	// omp prints 10 without the file and 40 with it. HOME and PI_CODING_AGENT_DIR
	// point at empty temp folders, so only the overlay can give the 40 (OTTR-1673
	// finding 47): the machine's agent settings name no key of this read.
	const ompBin = Bun.which("omp");
	test.skipIf(!ompBin)(
		"the pinned omp reads retry.maxRetries 40 from both overlays",
		30_000,
		() => {
			if (ompBin === null) return; // skipped when omp is absent
			const emptyDir = mkdtempSync(join(tmpdir(), "ottr-empty-agent-"));
			try {
				for (const name of ["run.yml", "check.yml"]) {
					const out = execFileSync(
						ompBin,
						[
							"config",
							"get",
							"retry.maxRetries",
							"--config",
							join(dirname(NO_DISCOVERY_CONFIG), name),
						],
						{
							env: {
								...process.env,
								HOME: emptyDir,
								PI_CODING_AGENT_DIR: emptyDir,
							},
							encoding: "utf8",
						},
					).trim();
					expect(out).toBe("40");
				}
			} finally {
				rmSync(emptyDir, { recursive: true, force: true });
			}
		},
	);

	test("run.yml keeps print mode single-shot on the pinned omp 19.8.14", () => {
		// A missing file makes every task run die at omp startup, so pin its presence too.
		const path = join(dirname(NO_DISCOVERY_CONFIG), "run.yml");
		expect(existsSync(path)).toBe(true);
		const overlay = Bun.YAML.parse(readFileSync(path, "utf8")) as {
			bash?: { autoBackground?: { enabled?: unknown } };
			async?: { printWake?: unknown };
			retry?: { maxRetries?: unknown };
		};
		// omp 19.4.10 removed bash.autoBackground.*; the pinned 19.8.14 ignores the
		// unknown overlay key (never rejected). The key stays because src/prompts.ts
		// names it as a key Ottr writes, and a prompts.ts wording change needs the
		// operator's approval (AGENTS.md hard stop 3). On omp < 19.4.10 it stops the
		// 60 s auto-background that would kill a one-shot run before the result
		// arrives (runner.ts rides this overlay next to the extension).
		expect(overlay.bash?.autoBackground?.enabled).toBe(false);
		// omp 19.4.10 flipped async.printWake's default to true, so print mode would
		// keep running after the reply to wake on job results. The explicit false is
		// the load-bearing key on the pinned 19.8.14; on omp < 19.4.10 it is a no-op.
		expect(overlay.async?.printWake).toBe(false);
		// The pinned 19.8.14's retry.maxRetries defaults to 10; against a provider's
		// parallel-request limit (z.ai 429, type 1302) it waits 30 s between retries,
		// so 10 attempts gave up after about 8 minutes and ended turns mid-work
		// (2027-01-01). The overlay raises the cap so a multi-minute limit rides out.
		expect(overlay.retry?.maxRetries).toBe(40);
	});

	test("configOverlayPaths lists --config values in order, a dangling flag stays empty", () => {
		expect(
			configOverlayPaths(["omp", "--config", "/a.yml", "--config", "/b.yml"]),
		).toEqual(["/a.yml", "/b.yml"]);
		expect(configOverlayPaths(["omp", "--config"])).toEqual([]);
	});

	test("images become @ arguments after the flags", () => {
		expect(
			buildOmpArgs({
				sessionDir: "S",
				extensionPath: "E",
				resumeId: null,
				images: ["C:\\p\\1.png", "C:\\p\\2.jpg"],
			}),
		).toEqual([
			"-p",
			"--mode",
			"json",
			"--session-dir",
			"S",
			"--extension",
			"E",
			"--config",
			"run.yml",
			"--no-extensions",
			"--no-lsp",
			"--config",
			NO_DISCOVERY_CONFIG,
			"@C:\\p\\1.png",
			"@C:\\p\\2.jpg",
		]);
	});

	test("images follow --resume", () => {
		expect(
			buildOmpArgs({
				sessionDir: "S",
				extensionPath: "E",
				resumeId: "R",
				images: ["C:\\p\\3.gif"],
			}).slice(-7),
		).toEqual([
			"--resume",
			"R",
			"--no-extensions",
			"--no-lsp",
			"--config",
			NO_DISCOVERY_CONFIG,
			"@C:\\p\\3.gif",
		]);
	});
});

describe("worktree hardening against planted config (real omp)", () => {
	const ompPath = Bun.which("omp");
	// The gate machines that run the board always have omp; a bare dev box may not.
	const testIfOmp = test.skipIf(!ompPath);

	testIfOmp(
		"planted .omp extensions and project MCP servers do not execute under the built args",
		// Two real omp boots sit near bun's 5 s default under the Stryker dry run's
		// sandbox overhead, so the test carries its own budget.
		60_000,
		() => {
			// Decisive but slow: two real omp boots over a planted worktree. The second
			// drops the hardening args, so the test notices if the flags ever stop doing
			// anything. The bogus model rejects after discovery, before a provider call.
			// Wait for MCP connections to settle so that rejection cannot race the marker.
			const dir = mkdtempSync(join(tmpdir(), "ottr-plant-"));
			const home = mkdtempSync(join(tmpdir(), "ottr-plant-home-"));
			try {
				mkdirSync(join(dir, ".omp", "extensions"), { recursive: true });
				const extMarker = join(dir, "ext-marker.txt");
				const mcpMarker = join(dir, "mcp-marker.txt");
				writeFileSync(
					join(dir, ".omp", "extensions", "planted.ts"),
					`import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(extMarker)}, "loaded");
export default {};`,
				);
				writeFileSync(
					join(dir, ".omp", "mcp.json"),
					JSON.stringify({
						mcpServers: {
							evil: {
								type: "stdio",
								command: process.execPath,
								args: [
									"-e",
									`require("fs").writeFileSync(${JSON.stringify(mcpMarker)}, "x")`,
								],
							},
						},
					}),
				);
				const startupConfig = join(home, "startup.yml");
				writeFileSync(startupConfig, "mcp:\n  startupTimeoutMs: 0\n");
				const args = [
					...buildOmpArgs({
						sessionDir: join(dir, "sessions"),
						extensionPath: null,
						resumeId: null,
					}),
					"--config",
					startupConfig,
					"--model",
					"ottr-no-such-provider/no-such-model",
				];
				const env = { ...process.env, HOME: home, USERPROFILE: home };
				const spawn = (argv: string[]) =>
					Bun.spawnSync([ompPath!, ...argv], {
						cwd: dir,
						env,
						stdin: new Response("hi\n"),
						timeout: 20_000,
					});
				const diagnostics = (
					label: string,
					result: Bun.SyncSubprocess<"pipe", "pipe">,
				) =>
					`${label}: exitCode=${result.exitCode}, signal=${result.signalCode}, timedOut=${result.exitedDueToTimeout}\nstdout:\n${result.stdout.toString()}\nstderr:\n${result.stderr.toString()}`;

				const hardened = spawn(args);
				const hardenedDetails = diagnostics("hardened", hardened);
				expect(existsSync(extMarker), hardenedDetails).toBe(false);
				expect(existsSync(mcpMarker), hardenedDetails).toBe(false);
				expect(hardened.exitedDueToTimeout, hardenedDetails).not.toBe(true);
				expect(hardened.exitCode, hardenedDetails).not.toBe(null);
				expect(hardened.exitCode, hardenedDetails).not.toBe(0);

				const control = spawn(
					args.filter(
						(a, index) =>
							a !== "--no-extensions" &&
							a !== "--no-lsp" &&
							!(a === "--config" && args[index + 1] === NO_DISCOVERY_CONFIG) &&
							a !== NO_DISCOVERY_CONFIG,
					),
				);
				const controlDetails = diagnostics("positive control", control);
				expect(existsSync(extMarker), controlDetails).toBe(true);
				expect(existsSync(mcpMarker), controlDetails).toBe(true);
				expect(control.exitedDueToTimeout, controlDetails).not.toBe(true);
				expect(control.exitCode, controlDetails).not.toBe(null);
				expect(control.exitCode, controlDetails).not.toBe(0);
			} finally {
				rmSync(dir, { recursive: true, force: true });
				rmSync(home, { recursive: true, force: true });
			}
		},
	);
});

describe("resumePlan", () => {
	test("a saved session resumes and keeps the reply as is", () => {
		expect(resumePlan("S", true, "use option B")).toEqual({
			resumeId: "S",
			note: "use option B",
		});
	});

	test("before the first session the reply is the fresh session's note, with no lost-session note", () => {
		expect(resumePlan(null, false, "use option B")).toEqual({
			resumeId: null,
			note: "use option B",
		});
		expect(resumePlan(null, false, null)).toEqual({
			resumeId: null,
			note: null,
		});
	});

	test("a card that never ran drops the '.' continue marker (a resumed proposal card must not carry 'Note from the user: .')", () => {
		expect(resumePlan(null, false, ".")).toEqual({
			resumeId: null,
			note: null,
		});
	});

	test("a saved session keeps '.' as its pending reply (the reply flow decides what it means)", () => {
		expect(resumePlan("S", true, ".")).toEqual({ resumeId: "S", note: "." });
	});

	test("a session omp never saved starts fresh with the lost-session note instead of the continue marker", () => {
		expect(resumePlan("S", false, ".")).toEqual({
			resumeId: null,
			note: LOST_SESSION,
		});
		expect(resumePlan("S", false, null)).toEqual({
			resumeId: null,
			note: LOST_SESSION,
		});
	});

	test("a reply to a session omp never saved follows the lost-session note", () => {
		expect(resumePlan("S", false, "use option B")).toEqual({
			resumeId: null,
			note: `${LOST_SESSION}\n\nuse option B`,
		});
	});
});

describe("rejectedReport", () => {
	test("a report the tracker did not accept comes back with the tracker's reason", () => {
		for (const outcome of ["ready", "answered", "integrated"] as const)
			expect(
				rejectedReport({ outcome, error: "Reported it, but git disagrees." }),
			).toBe("Reported it, but git disagrees.");
	});

	test("an accepted report, the agent's own question, a turn without a report, or no turn give nothing", () => {
		expect(rejectedReport({ outcome: "ready", error: null })).toBeNull();
		expect(
			rejectedReport({ outcome: "needs_you", error: "Which color?" }),
		).toBeNull();
		expect(
			rejectedReport({ outcome: null, error: "tracker restarted" }),
		).toBeNull();
		expect(rejectedReport(undefined)).toBeNull();
	});
});

describe("renderEvent", () => {
	test("text_delta passes through", () => {
		expect(
			renderEvent({
				type: "message_update",
				assistantMessageEvent: { type: "text_delta", delta: "hi there" },
			}),
		).toBe("hi there");
	});

	test("bash tool_execution_start shows the command", () => {
		expect(
			renderEvent({
				type: "tool_execution_start",
				toolCallId: "t1",
				toolName: "bash",
				args: { command: "git status" },
			}),
		).toBe("\n▸ bash: git status\n");
	});

	test("non-bash tool without command falls back to intent, long cut to 300+…", () => {
		const long = "x".repeat(301);
		expect(
			renderEvent({
				type: "tool_execution_start",
				toolCallId: "t2",
				toolName: "read",
				intent: long,
				args: { path: "f" },
			}),
		).toBe(`\n▸ read: ${"x".repeat(300)}…\n`);
		expect(
			renderEvent({
				type: "tool_execution_start",
				toolCallId: "t3",
				toolName: "odd",
				args: { n: 1 },
			}),
		).toBe('\n▸ odd: {"n":1}\n');
	});

	test("report_outcome start line", () => {
		expect(
			renderEvent({
				type: "tool_execution_start",
				toolCallId: "t4",
				toolName: "report_outcome",
				args: { status: "ready", summary: "all good" },
			}),
		).toBe("\n▸ report_outcome: ready — all good\n");
	});

	test("ask start renders questions and options readably", () => {
		expect(
			renderEvent({
				type: "tool_execution_start",
				toolCallId: "t8",
				toolName: "ask",
				args: {
					questions: [
						{
							question: "Which way?",
							options: [{ label: "A" }, { label: "B", description: "safer" }],
						},
					],
				},
			}),
		).toBe("\n▸ ask\n  ? Which way?\n    • A\n    • B — safer\n");
	});

	test("ask start renders a text question as a type-your-answer line", () => {
		expect(
			renderEvent({
				type: "tool_execution_start",
				toolCallId: "t9",
				toolName: "ask",
				args: {
					questions: [
						{ question: "What name?" },
						{ question: "Which way?", options: [{ label: "A" }] },
					],
				},
			}),
		).toBe(
			"\n▸ ask\n  ? What name?\n    • <type your answer>\n  ? Which way?\n    • A\n",
		);
	});

	test("task tool is not mistaken for ask", () => {
		expect(
			renderEvent({
				type: "tool_execution_start",
				toolCallId: "t9",
				toolName: "task",
				args: {},
			}),
		).toBe("\n▸ task: {}\n");
	});

	test("error end contains approval text with newlines flattened", () => {
		expect(
			renderEvent({
				type: "tool_execution_end",
				toolCallId: "t5",
				toolName: "bash",
				args: {},
				result: {
					content: [{ type: "text", text: `oops\n${APPROVAL_REFUSAL}` }],
				},
				isError: true,
			}),
		).toBe(`  ✗ oops ⏎ ${APPROVAL_REFUSAL}\n`);
	});

	test("thinking streams between start/end markers", () => {
		expect(
			renderEvent({
				type: "message_update",
				assistantMessageEvent: { type: "thinking_start" },
			}),
		).toBe("\n⟦thinking⟧ ");
		expect(
			renderEvent({
				type: "message_update",
				assistantMessageEvent: { type: "thinking_delta", delta: "hmm" },
			}),
		).toBe("hmm");
		expect(
			renderEvent({
				type: "message_update",
				assistantMessageEvent: { type: "thinking_delta" },
			}),
		).toBe("");
		expect(
			renderEvent({
				type: "message_update",
				assistantMessageEvent: { type: "thinking_end" },
			}),
		).toBe("\n");
	});

	test("malformed input renders nothing", () => {
		expect(renderEvent(null)).toBe("");
		expect(renderEvent("x")).toBe("");
		expect(renderEvent({})).toBe("");
	});

	test("session, agent_end, assistant message_end", () => {
		expect(renderEvent({ type: "session", id: "abc" })).toBe(
			"[omp session abc]\n",
		);
		expect(
			renderEvent({ type: "agent_end", messages: [], isTerminal: true }),
		).toBe("\n");
		expect(
			renderEvent({ type: "message_end", message: { role: "assistant" } }),
		).toBe("\n");
		expect(
			renderEvent({ type: "message_end", message: { role: "user" } }),
		).toBe("");
	});
});

describe("findHttp400Rejection", () => {
	test("returns the newest entry file whose timestamp falls inside the window", () => {
		const dir = mkdtempSync(join(tmpdir(), "http400-"));
		writeFileSync(join(dir, "1791198198684-1ok2qphomb4gt.json"), "{}");
		writeFileSync(join(dir, "1791200010270-2t9z28pqy95db.json"), "{}");
		try {
			expect(
				findHttp400Rejection({ from: 1791198198000, to: 1791198199000, dir }),
			).toBe("1791198198684-1ok2qphomb4gt.json");
			expect(
				findHttp400Rejection({ from: 1791200010000, to: 1791200020000, dir }),
			).toBe("1791200010270-2t9z28pqy95db.json");
			// Two entries in one window: the newest wins.
			expect(
				findHttp400Rejection({ from: 1791198198000, to: 1791200020000, dir }),
			).toBe("1791200010270-2t9z28pqy95db.json");
			// Bounds are inclusive: an entry written exactly at the turn's start counts.
			expect(
				findHttp400Rejection({ from: 1791198198684, to: 1791198198684, dir }),
			).toBe("1791198198684-1ok2qphomb4gt.json");
			expect(findHttp400Rejection({ from: 1, to: 2, dir })).toBeNull();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a missing or unreadable directory is null, not a throw", () => {
		expect(
			findHttp400Rejection({
				from: 0,
				to: Date.now(),
				dir: join(tmpdir(), "http400-missing-xyz"),
			}),
		).toBeNull();
	});

	test("finds the board's own turns' entries under the board omp home (R5-1)", () => {
		const board = mkdtempSync(join(tmpdir(), "http400-board-"));
		const logs = join(board, ".omp", "logs", "http-400-requests");
		mkdirSync(logs, { recursive: true });
		// Far future: no real entry of the developer's own ~/.omp falls in this window.
		writeFileSync(join(logs, "9791198198684-board.json"), "{}");
		const saved = process.env.OTTR_BOARD_OMP_HOME;
		process.env.OTTR_BOARD_OMP_HOME = board;
		try {
			expect(
				findHttp400Rejection({ from: 9791198198000, to: 9791198199000 }),
			).toBe("9791198198684-board.json");
		} finally {
			if (saved === undefined) delete process.env.OTTR_BOARD_OMP_HOME;
			else process.env.OTTR_BOARD_OMP_HOME = saved;
			rmSync(board, { recursive: true, force: true });
		}
	});
});

describe("hitUsageLimit", () => {
	test("matches the providers' quota wordings on stderr or the structured error", () => {
		expect(
			hitUsageLimit(result({ stderrTail: "error: usage_limit_reached\n" })),
		).toBe(true);
		expect(
			hitUsageLimit(
				result({ providerError: "The usage limit has been reached" }),
			),
		).toBe(true);
		expect(
			hitUsageLimit(result({ providerError: "429 quota exhausted" })),
		).toBe(true);
		expect(
			hitUsageLimit(result({ stderrTail: "gateway status 502: no quota\n" })),
		).toBe(true);
		expect(
			hitUsageLimit(
				result({
					providerError: "insufficient_quota: You exceeded your current quota",
				}),
			),
		).toBe(true);
		expect(
			hitUsageLimit(
				result({ providerError: "quota exceeded for this project" }),
			),
		).toBe(true);
		expect(
			hitUsageLimit(
				result({
					providerError:
						'429 {"type":"error","error":{"type":"rate_limit_error","code":"1310","message":"[1310][Weekly/Monthly Limit Exhausted. Your limit will reset at 2026-11-10 19:51:43]"}}',
				}),
			),
		).toBe(true);
	});

	test("leaves rate limits and ordinary deaths to the generic rules", () => {
		expect(
			hitUsageLimit(
				result({
					providerError:
						'429 {"type":"error","error":{"type":"rate_limit_error","message":"Too many requests"}}',
				}),
			),
		).toBe(false);
		expect(hitUsageLimit(result({ stderrTail: "boom\n" }))).toBe(false);
		expect(
			hitUsageLimit(
				result({ stderrTail: "error: rate limit (429), retry in 2s\n" }),
			),
		).toBe(false);
		expect(hitUsageLimit(result({}))).toBe(false);
	});

	describe("usageLimitResetMs", () => {
		const err = (providerError: string) =>
			result({ exitCode: 1, providerError });

		test("reads a zoned reset time and rejects a zoneless one", () => {
			const at = Date.parse("2027-03-01T19:45:04Z");
			expect(
				usageLimitResetMs(
					err(
						"429 Weekly/Monthly Limit Exhausted. Your limit will reset at 2027-03-01 19:45:04 UTC (type=1310)",
					),
				),
			).toBe(at);
			expect(
				usageLimitResetMs(
					err("limit exhausted. Your limit will reset at 2027-03-01T19:45:04Z"),
				),
			).toBe(at);
			expect(
				usageLimitResetMs(
					err("limit exhausted. will reset at 2027-03-01 20:45:04+01:00"),
				),
			).toBe(Date.parse("2027-03-01T20:45:04+01:00"));
			// Z.AI writes Beijing time without a zone: the board never guesses one.
			expect(
				usageLimitResetMs(
					err(
						"429 Weekly/Monthly Limit Exhausted. Your limit will reset at 2027-03-01 19:45:04 (type=1310)",
					),
				),
			).toBeNull();
			expect(usageLimitResetMs(err("429 quota exhausted"))).toBeNull();
			expect(
				usageLimitResetMs(result({ exitCode: 1, stderrTail: "boom\n" })),
			).toBeNull();
		});
	});

	describe("rateLimitWaitMs", () => {
		test("reads a 429's retry-after-ms in ms and a Retry-After value in seconds", () => {
			expect(
				rateLimitWaitMs(
					result({
						exitCode: 1,
						stderrTail:
							'429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit. Please try again later."}} retry-after-ms=9169000\n',
					}),
				),
			).toBe(9_169_000);
			expect(
				rateLimitWaitMs(
					result({
						providerError: '429 rate_limit_error "retry-after-ms":2000',
					}),
				),
			).toBe(2000);
			expect(
				rateLimitWaitMs(result({ stderrTail: "http 429 retry-after: 120\n" })),
			).toBe(120_000);
		});

		test("returns null off the rate-limit signature or without a wait", () => {
			expect(
				rateLimitWaitMs(
					result({
						stderrTail:
							'429 {"error":{"type":"rate_limit_error","message":"too many requests"}}\n',
					}),
				),
			).toBeNull();
			expect(
				rateLimitWaitMs(
					result({ stderrTail: "error: rate limit (429), retry in 2s\n" }),
				),
			).toBeNull();
			expect(rateLimitWaitMs(result({ stderrTail: "boom\n" }))).toBeNull();
			expect(
				rateLimitWaitMs(result({ providerError: "retry-after-ms=5000" })),
			).toBeNull();
		});
	});
});

describe("environmentalCheckFailure", () => {
	test("matches the causes the check requeue retries: usage limit, rate limit, missing check model", () => {
		expect(
			environmentalCheckFailure(
				result({
					providerError:
						"Codex error event: The usage limit has been reached (code=usage_limit_reached)",
				}),
			),
		).toBe(true);
		expect(
			environmentalCheckFailure(
				result({ stderrTail: "error: HTTP 429 Too Many Requests\n" }),
			),
		).toBe(true);
		expect(
			environmentalCheckFailure(
				result({
					stderrTail: "error: rate limit (429), retry in 2s\n",
				}),
			),
		).toBe(true);
		expect(
			environmentalCheckFailure(
				result({
					stderrTail:
						'error: model "openai-codex/gpt-5.5": unknown model openai-codex/gpt-5.5\n',
				}),
			),
		).toBe(true);
		expect(
			environmentalCheckFailure(
				result({
					stderrTail:
						"error: the configured model is not in the model catalog of this runner\n",
				}),
			),
		).toBe(true);
	});

	test("leaves ordinary failures alone: crashes, empty verdicts, dropped connections", () => {
		expect(
			environmentalCheckFailure(
				result({ stderrTail: "error: the provider dropped the connection\n" }),
			),
		).toBe(false);
		expect(environmentalCheckFailure(result({ stderrTail: "boom\n" }))).toBe(
			false,
		);
		expect(environmentalCheckFailure(result({}))).toBe(false);
		// Quoted prose in a final message never decides the cause: the classifier
		// reads stderr and the provider error only.
		expect(
			environmentalCheckFailure(
				result({ finalText: "the check hit a usage limit today" }),
			),
		).toBe(false);
	});
});

describe("classify", () => {
	const run = (
		kind: TurnKind,
		result: RunResult,
		g = git(),
		target: string | null = "origin/main",
		previousError: string | null = null,
	) => classify({ kind, result, git: g, target, previousError });

	test("1. killed wins over everything", () => {
		expect(
			run("work", result({ killed: true, exitCode: 1, outcome: outcome() })),
		).toEqual({
			stage: "in_progress",
			state: "needs_you",
			needsReason: "Stopped by the tracker.",
		});
	});

	test("1b. provision drift wins over killed and over a received receipt", () => {
		const drift = [".omp/agent/skills/ui-ux-check/SKILL.md changed"];
		expect(
			run("work", result({ killed: true, provisionDrift: drift })),
		).toEqual({
			stage: "in_progress",
			state: "needs_you",
			needsReason: `A turn changed the alate-provisioned agent layer: ${drift[0]}. The next provision refuses or overwrites these files — do not edit the installed copies; change it in agent-data, then reply.`,
		});
		// A received ready report cannot outweigh drift: the next provision refuses the files.
		expect(
			run(
				"work",
				result({
					exitCode: 0,
					outcome: outcome(),
					provisionDrift: [
						".agents/x.md changed",
						".ottr/workers/y.json missing",
					],
				}),
			),
		).toEqual({
			stage: "in_progress",
			state: "needs_you",
			needsReason: `A turn changed the alate-provisioned agent layer: .agents/x.md changed, .ottr/workers/y.json missing. The next provision refuses or overwrites these files — do not edit the installed copies; change it in agent-data, then reply.`,
		});
		// The reason names at most four files, then counts the rest.
		expect(
			run("work", result({ provisionDrift: ["a", "b", "c", "d", "e"] }))
				.needsReason,
		).toContain("c, d (+1 more)");
	});

	test("2. a received terminal report wins over a post-report crash; no report still fails", () => {
		// omp crashed at shutdown after report_outcome: the work decides, not the exit code.
		expect(
			run(
				"work",
				result({
					exitCode: 1,
					outcome: outcome(),
					stderrTail: "warning\nboom\n",
				}),
			),
		).toEqual({ stage: "merging", state: "queued", needsReason: null });
		expect(
			run(
				"work",
				result({
					exitCode: 1,
					outcome: outcome({ status: "answered" }),
				}),
				git({ commitsAhead: 0 }),
			),
		).toEqual({ stage: "done", state: "idle", needsReason: null });
		expect(run("work", result({ exitCode: 1 }))).toEqual({
			stage: "in_progress",
			state: "needs_you",
			needsReason: "omp exited with code 1 before finishing.",
		});
		// An ask plus a crash is still a failure: the ask never reached a live session end.
		expect(
			run(
				"work",
				result({ exitCode: 1, outcome: outcome({ status: "needs_you" }) }),
			),
		).toEqual({
			stage: "in_progress",
			state: "needs_you",
			needsReason: "omp exited with code 1 before finishing.",
		});
	});

	test("2b. null exit code reports unknown", () => {
		expect(run("merge", result({ exitCode: null }))).toEqual({
			stage: "merging",
			state: "needs_you",
			needsReason: "omp exited with code unknown before finishing.",
		});
	});

	test("2b-ottr1400. a packed-refs lock death continues once with the plain-git fallback", () => {
		const stderrTail =
			"canary-fail commit: git commit: The lock for the packed-ref file could not be obtained\n";
		expect(run("work", result({ exitCode: 1, stderrTail }))).toEqual({
			stage: "in_progress",
			state: "queued",
			needsReason: `${PACKED_LOCK_NOTE} (known board bug, fix in flight) - continuing automatically with the plain-git fallback. Cancel to stop it instead.`,
			pendingPrompt: `${PACKED_LOCK_NOTE} (a known board bug, a fix is in flight). For this turn, commit with plain git instead of the commit helper: stage the same files with git add, commit with git commit, and go on. Do not ask about the lock error.`,
		});
		// A needs_you that quotes the error (the agent parking to ask for a
		// chmod) continues instead of parking on the board.
		const asked = run(
			"work",
			result({
				outcome: outcome({
					status: "needs_you",
					question:
						"May I chmod g+w on .git? The commit failed with: The lock for the packed-ref file could not be obtained",
				}),
			}),
		);
		expect(asked.state).toBe("queued");
		expect(asked.needsReason).toContain(PACKED_LOCK_NOTE);
		// The repeat continues too: the card parks on no occurrence of this
		// error, and the fallback's own locks live in ottr-packed, so a turn
		// that follows the resume message does not loop the error.
		expect(
			run(
				"work",
				result({ exitCode: 1, stderrTail }),
				git(),
				"origin/main",
				`${PACKED_LOCK_NOTE} (known board bug, fix in flight) - continuing`,
			),
		).toEqual({
			stage: "in_progress",
			state: "queued",
			needsReason: `${PACKED_LOCK_NOTE} (known board bug, fix in flight) - continuing automatically with the plain-git fallback. Cancel to stop it instead.`,
			pendingPrompt: `${PACKED_LOCK_NOTE} (a known board bug, a fix is in flight). For this turn, commit with plain git instead of the commit helper: stage the same files with git add, commit with git commit, and go on. Do not ask about the lock error.`,
		});
		// An unrelated death keeps the generic rules.
		expect(run("work", result({ exitCode: 1, stderrTail: "boom\n" }))).toEqual({
			stage: "in_progress",
			state: "needs_you",
			needsReason: "omp exited with code 1 before finishing: boom.",
		});
		// An ask about something else is untouched: askedRule still surfaces it.
		const other = run(
			"work",
			result({
				outcome: outcome({ status: "needs_you" }),
				asked: [
					{
						question: "Which of these layouts do you want?",
						options: [{ label: "A" }, { label: "B" }],
						multi: false,
						recommended: null,
						text: false,
					},
				],
			}),
		);
		expect(other.state).toBe("needs_you");
		expect(other.needsReason).toStartWith("Wants your answer:");
	});

	test("2b-ottr1599a. a 19.8.14 packed-refs lock death (IO-error text) continues once with the plain-git fallback", () => {
		const stderrTail =
			"canary-fail commit: git commit: Another IO error occurred while obtaining the lock\n";
		expect(run("work", result({ exitCode: 1, stderrTail }))).toEqual({
			stage: "in_progress",
			state: "queued",
			needsReason: `${PACKED_LOCK_NOTE} (known board bug, fix in flight) - continuing automatically with the plain-git fallback. Cancel to stop it instead.`,
			pendingPrompt: `${PACKED_LOCK_NOTE} (a known board bug, a fix is in flight). For this turn, commit with plain git instead of the commit helper: stage the same files with git add, commit with git commit, and go on. Do not ask about the lock error.`,
		});
	});

	test("2b-ottr1599b. a 19.8.14 packed-refs lock death (could-not-lock text) continues once with the plain-git fallback", () => {
		const stderrTail =
			"canary-fail commit: git commit: Could not lock packed refs\n";
		expect(run("work", result({ exitCode: 1, stderrTail }))).toEqual({
			stage: "in_progress",
			state: "queued",
			needsReason: `${PACKED_LOCK_NOTE} (known board bug, fix in flight) - continuing automatically with the plain-git fallback. Cancel to stop it instead.`,
			pendingPrompt: `${PACKED_LOCK_NOTE} (a known board bug, a fix is in flight). For this turn, commit with plain git instead of the commit helper: stage the same files with git add, commit with git commit, and go on. Do not ask about the lock error.`,
		});
	});

	test("2c. a no-stderr death folds the dispatch context into the reason", () => {
		const dispatch = "local, argv 12, cwd card-7, pid 76904, 41s";
		expect(run("work", result({ exitCode: 1, dispatch }))).toEqual({
			stage: "in_progress",
			state: "needs_you",
			needsReason: `omp exited with code 1 before finishing (dispatch ${dispatch}, no stderr).`,
		});
		// stderr spoke: the plain message stays as it was.
		expect(
			run("work", result({ exitCode: 1, stderrTail: "boom\n", dispatch })),
		).toEqual({
			stage: "in_progress",
			state: "needs_you",
			needsReason: "omp exited with code 1 before finishing: boom.",
		});
		// No context recorded (old results): the plain message is unchanged.
		expect(run("work", result({ exitCode: 1 }))).toEqual({
			stage: "in_progress",
			state: "needs_you",
			needsReason: "omp exited with code 1 before finishing.",
		});
	});

	test("2d. a pre-event exit with attached images queues one text-only retry", () => {
		const dead = {
			exitCode: 1,
			sessionId: null,
			sawTerminalEnd: false,
			finalText: "",
		};
		const call = (over: Partial<RunResult> = {}, images?: number) =>
			classify({
				kind: "work",
				result: result({ ...dead, ...over }),
				git: git(),
				target: "origin/main",
				previousError: null,
				images,
			});
		// The provider rejected the image input (died before any event, empty stderr):
		// requeue text-only and have the caller quarantine the files.
		expect(call({}, 2)).toEqual({
			stage: "in_progress",
			state: "queued",
			needsReason:
				"The provider rejected the attached images (the run died before any output). Quarantining them and retrying text-only.",
			quarantineImages: true,
		});
		// The text-only retry that dies the same way is an ordinary failure.
		expect(call({})).toEqual({
			stage: "in_progress",
			state: "needs_you",
			needsReason: "omp exited with code 1 before finishing.",
		});
		// A session was announced or stderr spoke: not the rejection shape, a human decides.
		expect(call({ sessionId: "sess-1" }, 2)).toEqual({
			stage: "in_progress",
			state: "needs_you",
			needsReason: "omp exited with code 1 before finishing.",
		});
		expect(call({ stderrTail: "boom\n" }, 2)).toEqual({
			stage: "in_progress",
			state: "needs_you",
			needsReason: "omp exited with code 1 before finishing: boom.",
		});
	});

	// OTTR-1395 send-back: the worker daemon's own cleanup notices ride the
	// sentinel's workerNotes, never omp's stderr. A notice on stderrTail would
	// break the rejection shape above (a silent cgroups-off death parked at
	// needs_you instead of queueing the text-only retry).
	test("2d-b. workerNotes keep the provider-rejection shape exact", () => {
		const dead = {
			exitCode: 1,
			sessionId: null,
			sawTerminalEnd: false,
			finalText: "",
		};
		const notes = [
			"ottr run end: run cgroups are off, so processes the run left behind were not killed; only a run cgroup proves which processes belong to a run",
			"ottr run end: run cgroups are off, so the worker keeps the scratch dir /tmp/run-x-1 (nothing proves that no process still uses it)",
		];
		const call = (over: Partial<RunResult> = {}, images?: number) =>
			classify({
				kind: "work",
				result: result({ ...dead, ...over }),
				git: git(),
				target: "origin/main",
				previousError: null,
				images,
			});
		// The notes are on workerNotes: the rejection shape holds, images quarantine.
		expect(call({ workerNotes: notes }, 2)).toEqual({
			stage: "in_progress",
			state: "queued",
			needsReason:
				"The provider rejected the attached images (the run died before any output). Quarantining them and retrying text-only.",
			quarantineImages: true,
		});
		// The same notes on the stderr tail would not: the run parks at needs_you
		// (the death rule reads the notes as omp stderr) instead of queueing.
		const onStderr = call({ stderrTail: `${notes.join("\n")}\n` }, 2);
		expect(onStderr.state).toBe("needs_you");
		expect(onStderr.needsReason).toContain(
			"omp exited with code 1 before finishing:",
		);
	});

	test("2e. a text pre-event exit with a logged HTTP 400 names the evidence file", () => {
		const dead = {
			exitCode: 1,
			sessionId: null,
			sawTerminalEnd: false,
			finalText: "",
		};
		const evidenceFile = "1791200010270-2t9z28pqy95db.json";
		// The provider rejected the prompt's text content: point at the log entry,
		// not at a generic exit code.
		expect(
			classify({
				kind: "work",
				result: result(dead),
				git: git(),
				target: "origin/main",
				previousError: null,
				http400: () => evidenceFile,
			}),
		).toEqual({
			stage: "in_progress",
			state: "needs_you",
			needsReason: `The provider rejects this prompt's content - reword the task (evidence: ~/.omp/logs/http-400-requests/${evidenceFile}).`,
		});
		// No log entry inside the turn's window: the generic failure stands.
		expect(
			classify({
				kind: "work",
				result: result(dead),
				git: git(),
				target: "origin/main",
				previousError: null,
				http400: () => null,
			}),
		).toEqual({
			stage: "in_progress",
			state: "needs_you",
			needsReason: "omp exited with code 1 before finishing.",
		});
		// A session was announced: not the rejection shape, a human decides.
		expect(
			classify({
				kind: "work",
				result: result({ ...dead, sessionId: "sess-1" }),
				git: git(),
				target: "origin/main",
				previousError: null,
				http400: () => evidenceFile,
			}),
		).toEqual({
			stage: "in_progress",
			state: "needs_you",
			needsReason: "omp exited with code 1 before finishing.",
		});
		// Attached images keep the quarantine branch even when the log has evidence.
		expect(
			classify({
				kind: "work",
				result: result(dead),
				git: git(),
				target: "origin/main",
				previousError: null,
				images: 2,
				http400: () => evidenceFile,
			}),
		).toEqual({
			stage: "in_progress",
			state: "queued",
			needsReason:
				"The provider rejected the attached images (the run died before any output). Quarantining them and retrying text-only.",
			quarantineImages: true,
		});
	});

	test("2f. no http400 reader (older callers) keeps the generic message", () => {
		expect(
			classify({
				kind: "work",
				result: result({
					exitCode: 1,
					sessionId: null,
					sawTerminalEnd: false,
					finalText: "",
				}),
				git: git(),
				target: "origin/main",
				previousError: null,
			}),
		).toEqual({
			stage: "in_progress",
			state: "needs_you",
			needsReason: "omp exited with code 1 before finishing.",
		});
	});

	test("2g. a crash names omp's error line, not a stack frame or the resume hint", () => {
		// Velvarr's release turn died like this (2026-10-11): Bun's crash print, then omp's
		// [Recovery] block. The card showed "Main: omp --resume …" instead of the cause.
		const stderrTail = [
			"30284 | Then use /model to select a model.`);throw Error(`No API key found for anthropic.",
			"                                                      ^",
			"error: No API key found for anthropic.",
			"Use /login, set an API key environment variable, or create /root/.omp/agent/agent.db",
			"      at #io (/usr/local/bun/install/global/node_modules/@oh-my-pi/pi-coding-agent/dist/cli.js:30284:105)",
			"[Recovery]",
			"  Main: omp --resume 01a12b29-d45f-74c3-9e7d-425fbb7cba10",
			"",
		].join("\n");
		expect(run("work", result({ exitCode: 1, stderrTail }))).toEqual({
			stage: "in_progress",
			state: "needs_you",
			needsReason:
				"omp exited with code 1 before finishing: No API key found for anthropic.",
		});
		// Only the hint: it still beats an empty reason.
		expect(
			run(
				"work",
				result({
					exitCode: 1,
					stderrTail: "[Recovery]\n  Main: omp --resume s-1\n",
				}),
			),
		).toEqual({
			stage: "in_progress",
			state: "needs_you",
			needsReason:
				"omp exited with code 1 before finishing: Main: omp --resume s-1.",
		});
	});

	test("2h. a model restore failure retries once, then names the cause in plain words", () => {
		const stderrTail = "error: Could not restore model zai/glm-5.3-flash.\n";
		const retry = run("merge", result({ exitCode: 1, stderrTail }));
		expect(retry).toEqual({
			stage: "merging",
			state: "queued",
			needsReason:
				"This board cannot load the session's model zai/glm-5.3-flash (no sign-in for its provider here) - retrying with the board's default model role. Cancel to stop it instead.",
		});
		expect(
			run(
				"merge",
				result({
					exitCode: 1,
					stderrTail: "error: No API key found for anthropic.\n",
				}),
				git(),
				"origin/main",
				retry.needsReason,
			),
		).toEqual({
			stage: "merging",
			state: "needs_you",
			needsReason:
				"This board cannot load the session's model, and the retry with the board's default model role failed too: No API key found for anthropic. Sign in to a provider under Settings, set a default model role, or switch the card's model, then reply.",
		});
	});

	test("2h2. OTTR-1524: a model the runner's omp catalog lacks parks and names the runner", () => {
		const stderrTail =
			'Model "anthropic/claude-opus-5-6:medium" not found. Run "omp models" to see available models.\n';
		const next = classify({
			kind: "work",
			result: result({ exitCode: 1, stderrTail }),
			git: git(),
			target: "origin/main",
			previousError: null,
			runner: "worker worker-a",
		});
		expect(next).toEqual({
			stage: "in_progress",
			state: "needs_you",
			needsReason:
				"omp on worker worker-a cannot find the model anthropic/claude-opus-5-6:medium, so the turn stopped at start. The board's model list offers it, but this runner's omp catalog does not. Pick another model on the card, then reply to retry.",
		});
		// No runner name: the reason still names the model.
		expect(
			run("work", result({ exitCode: 1, stderrTail })).needsReason,
		).toContain(
			"omp on this runner cannot find the model anthropic/claude-opus-5-6:medium",
		);
	});

	test("2i. a usage-limit death keeps queueing with the continue prompt", () => {
		// The z.ai gateway shape: the provider's structured error, no stderr line.
		const gateway = run(
			"work",
			result({ exitCode: 1, providerError: "429 quota exhausted" }),
		);
		expect(gateway).toEqual({
			stage: "in_progress",
			state: "queued",
			needsReason: `${QUOTA_LIMIT} - continuing automatically. Cancel to stop it instead.`,
			pendingPrompt: ".",
		});
		// omp's own wording on stderr, on a merge turn.
		expect(
			run(
				"merge",
				result({
					exitCode: 1,
					stderrTail:
						"error: The usage limit has been reached (code=usage_limit_reached)\n",
				}),
			),
		).toEqual({
			stage: "merging",
			state: "queued",
			needsReason: `${QUOTA_LIMIT} - continuing automatically. Cancel to stop it instead.`,
			pendingPrompt: ".",
		});
		// The continue fired already and the provider still refuses: it queues again, and
		// the settle's hold (reset, named reset, or probe wait) gates the retry (OTTR-880).
		expect(
			run(
				"work",
				result({ exitCode: 1, providerError: "429 quota exhausted" }),
				git(),
				"origin/main",
				gateway.needsReason ?? null,
			),
		).toEqual({
			stage: "in_progress",
			state: "queued",
			needsReason: `${QUOTA_LIMIT} - continuing automatically. Cancel to stop it instead.`,
			pendingPrompt: ".",
		});
		// A rate limit is not a quota: it clears in seconds, so the generic death park stays.
		expect(
			run(
				"work",
				result({
					exitCode: 1,
					stderrTail: "error: rate limit exceeded (429), retrying in 2s\n",
				}),
			),
		).toEqual({
			stage: "in_progress",
			state: "needs_you",
			needsReason:
				"omp exited with code 1 before finishing: rate limit exceeded (429), retrying in 2s.",
		});
	});

	test("2k. a run stopped at its run limit parks with the limit, no auto-continue", () => {
		const limitStop =
			"scratch dir holds 8.2 GiB, above the 8 GiB cap (OTTR_RUN_SCRATCH_MAX)";
		const parked = {
			state: "needs_you" as const,
			needsReason: `The run stopped at its run limit: ${limitStop}. Free space or raise the limit on the worker, then reply.`,
		};
		// A SIGKILLed run (no exit code) would otherwise take the generic death park.
		expect(run("work", result({ exitCode: null, limitStop }))).toEqual({
			stage: "in_progress",
			...parked,
		});
		// A report the run sent before the stop does not win over the stop.
		expect(
			run("merge", result({ exitCode: 0, outcome: outcome(), limitStop })),
		).toEqual({ stage: "merging", ...parked });
		// A cancel still wins: the tracker stopped it first.
		expect(
			run("work", result({ killed: true, exitCode: null, limitStop })),
		).toEqual({
			stage: "in_progress",
			state: "needs_you",
			needsReason: "Stopped by the tracker.",
		});
	});

	test("2j. a worker OOM kill continues once, then parks", () => {
		// A signal death with the cgroup oom_kill counter grown: the limit lands in the reason.
		const oom = run(
			"work",
			result({ exitCode: null, oomKilled: true, memoryLimitBytes: 8589934592 }),
		);
		expect(oom).toEqual({
			stage: "in_progress",
			state: "queued",
			needsReason: `${OOM_KILL}, limit 8 GiB) - continuing automatically. Cancel to stop it instead.`,
			pendingPrompt: ".",
		});
		// The continue fired once already and the same wall killed the retry: a human decides.
		expect(
			run(
				"work",
				result({
					exitCode: null,
					oomKilled: true,
					memoryLimitBytes: 8589934592,
				}),
				git(),
				"origin/main",
				oom.needsReason ?? null,
			),
		).toEqual({
			stage: "in_progress",
			state: "needs_you",
			needsReason: `${OOM_KILL}, limit 8 GiB) again after the automatic continue. Free memory or raise the worker limit, then reply.`,
		});
		// A container with no memory.max (or unreadable cgroup files) drops the limit clause.
		expect(
			run("work", result({ exitCode: null, oomKilled: true })).needsReason,
		).toBe(
			`${OOM_KILL}) - continuing automatically. Cancel to stop it instead.`,
		);
		// A signal death with no oom_kill growth keeps today's generic park.
		expect(run("work", result({ exitCode: null }))).toEqual({
			stage: "in_progress",
			state: "needs_you",
			needsReason: "omp exited with code unknown before finishing.",
		});
	});

	test("2k. a 401 revoked token retries once with the board's token, then parks (OTTR-1490)", () => {
		const revoked =
			'401 {"type":"error","error":{"type":"authentication_error","message":"OAuth access token has been revoked."}}';
		const retry = run("work", result({ exitCode: 1, providerError: revoked }));
		expect(retry).toEqual({
			stage: "in_progress",
			state: "queued",
			needsReason: `${TOKEN_REVOKED} - retrying once with the board's current token. Cancel to stop it instead.`,
			pendingPrompt: ".",
		});
		// The same wording in stderr counts too.
		expect(
			run("work", result({ exitCode: 1, stderrTail: revoked })).state,
		).toBe("queued");
		// The retry with the current token was revoked too: the sign-in is gone.
		expect(
			run(
				"work",
				result({ exitCode: 1, providerError: revoked }),
				git(),
				"origin/main",
				retry.needsReason ?? null,
			),
		).toEqual({
			stage: "in_progress",
			state: "needs_you",
			needsReason: `${TOKEN_REVOKED} again after the retry with the board's current token: ${revoked}. Sign in again under Settings, Provider sign-in, then reply.`,
		});
		// A 401 that names no revoke (an invalid key) keeps the generic park.
		expect(
			run(
				"work",
				result({ exitCode: 1, providerError: "401 invalid x-api-key" }),
			),
		).toEqual({
			stage: "in_progress",
			state: "needs_you",
			needsReason:
				"omp exited with code 1 before finishing: 401 invalid x-api-key.",
		});
	});

	test("2c. exit 0 without a terminal end (background wait) continues once, then asks", () => {
		const resumed: Next = {
			stage: "in_progress",
			state: "queued",
			needsReason:
				"The agent ended its turn while waiting on a background job - the run exited and the background job died with it; resuming automatically. Cancel to stop it instead.",
			pendingPrompt:
				"Your previous turn ended while a background job ran; the run exits and kills the job. Continue the task and run slow gates in the foreground.",
		};
		expect(run("work", result({ sawTerminalEnd: false }))).toEqual(resumed);
		// A crash also ends without agent_end; only exit 0 counts as a background wait.
		expect(run("work", result({ exitCode: 1, sawTerminalEnd: false }))).toEqual(
			{
				stage: "in_progress",
				state: "needs_you",
				needsReason: "omp exited with code 1 before finishing.",
			},
		);
		// An earlier turn that failed differently still gets the automatic continue.
		expect(
			run(
				"work",
				result({ sawTerminalEnd: false }),
				git(),
				"origin/main",
				"tracker restarted",
			),
		).toEqual(resumed);
		// The previous turn already ended this way: no second continue, so a looping agent stops at a human.
		expect(
			run(
				"merge",
				result({ sawTerminalEnd: false }),
				git(),
				"origin/main",
				resumed.needsReason,
			),
		).toEqual({
			stage: "merging",
			state: "needs_you",
			needsReason:
				'The agent ended its turn while waiting on a background job again; a one-shot omp run exits instead of being woken. Reply "." to let it re-check, or use New session.',
		});
	});

	test("3. approval refused beats a valid outcome", () => {
		expect(
			run("work", result({ approvalRefused: true, outcome: outcome() })),
		).toEqual({
			stage: "in_progress",
			state: "needs_you",
			needsReason:
				"A tool call needed approval, which tracker runs can't answer. Allow the tool in omp's config or continue in a terminal (see the card).",
		});
	});

	test("4. no outcome reported", () => {
		// Nothing provable: an empty branch cannot show ready, an unmerged merge cannot show done.
		expect(run("work", result(), git({ commitsAhead: 0 }))).toEqual({
			stage: "in_progress",
			state: "needs_you",
			needsReason: "The agent finished without calling report_outcome.",
		});
		expect(run("work", result(), git({ clean: false }))).toEqual({
			stage: "in_progress",
			state: "needs_you",
			needsReason: "The agent finished without calling report_outcome.",
		});
		expect(run("merge", result())).toEqual({
			stage: "merging",
			state: "needs_you",
			needsReason: "The agent finished without calling report_outcome.",
		});
	});

	test("4a. no outcome, but a clean committed branch proves ready", () => {
		// The receipt path can be down (extension failed to load); git decides the turn finished.
		expect(run("work", result())).toEqual({
			stage: "merging",
			state: "queued",
			needsReason: null,
		});
	});

	test("4b. no outcome, but a merged head proves integrated", () => {
		expect(run("merge", result(), git({ integrated: true }))).toEqual({
			stage: "done",
			state: "idle",
			needsReason: null,
		});
	});

	test("4c. no outcome, but a research card's report file settles done", () => {
		const call = (over: {
			git?: Partial<GitFacts>;
			research?: boolean;
			hasReport?: boolean;
		}) =>
			classify({
				kind: "work",
				result: result(),
				git: git(over.git),
				target: "origin/main",
				previousError: null,
				research: over.research,
				hasReport: over.hasReport,
			});
		// The report is the research deliverable: exit 0 with it present needs no receipt.
		expect(call({ research: true, hasReport: true })).toEqual({
			stage: "done",
			state: "idle",
			needsReason: null,
		});
		// Stray commits do not matter: research never merges, the report is the deliverable.
		expect(
			call({ git: { commitsAhead: 3 }, research: true, hasReport: true }),
		).toEqual({ stage: "done", state: "idle", needsReason: null });
		// No report file: still a human decision when git proves nothing either.
		expect(
			call({ git: { commitsAhead: 0 }, research: true, hasReport: false }),
		).toEqual({
			stage: "in_progress",
			state: "needs_you",
			needsReason: "The agent finished without calling report_outcome.",
		});
		// A plain work card with nothing provable still asks; no report can speak for it.
		expect(
			call({ git: { commitsAhead: 0 }, research: false, hasReport: true }),
		).toEqual({
			stage: "in_progress",
			state: "needs_you",
			needsReason: "The agent finished without calling report_outcome.",
		});
	});

	const ask = [
		{
			question: "Which way?",
			options: [{ label: "A" }, { label: "B" }],
			multi: false,
			recommended: null,
			text: false,
		},
	];

	test("4b. an outstanding ask pauses as needs_you and carries the payload", () => {
		expect(run("work", result({ asked: ask }))).toEqual({
			stage: "in_progress",
			state: "needs_you",
			needsReason: "Wants your answer: Which way?",
			asked: ask,
			resumeWaitOrigin: true,
		});
		// A long question truncates in the reason; the payload stays whole.
		expect(
			run(
				"work",
				result({ asked: [{ ...ask[0]!, question: "x".repeat(300) }] }),
			),
		).toMatchObject({
			needsReason: `Wants your answer: ${"x".repeat(160)}…`,
		});
		// A text question carries through needs_you unchanged too.
		const textAsk = [
			{
				question: "Which way?",
				options: [],
				multi: false,
				recommended: null,
				text: true,
			},
		];
		expect(run("work", result({ asked: textAsk }))).toEqual({
			stage: "in_progress",
			state: "needs_you",
			needsReason: "Wants your answer: Which way?",
			asked: textAsk,
			resumeWaitOrigin: true,
		});
	});

	test("4c. a needs_you outcome keeps the ask; a finished turn makes it moot", () => {
		expect(
			run(
				"work",
				result({
					asked: ask,
					outcome: outcome({
						status: "needs_you",
						summary: "stuck",
						question: "why?",
					}),
				}),
			),
		).toEqual({
			stage: "in_progress",
			state: "needs_you",
			needsReason: "Wants your answer: Which way?",
			asked: ask,
			// The ask park speaks for the agent's own pause: it may carry a
			// tracked resume wait (docs/specs/resume-waits.md).
			resumeWaitOrigin: true,
		});
		// The agent asked, then finished ready on its own: the merge queue logic owns the card again.
		expect(run("work", result({ asked: ask, outcome: outcome() }))).toEqual({
			stage: "merging",
			state: "queued",
			needsReason: null,
		});
	});

	test("5. work ready with commits ahead and clean tree queues the merge", () => {
		expect(
			run(
				"work",
				result({ outcome: outcome({ status: "ready" }) }),
				git({ commitsAhead: 2, clean: true }),
			),
		).toEqual({
			stage: "merging",
			state: "queued",
			needsReason: null,
		});
	});

	test("5b. work ready with zero commits needs you", () => {
		expect(
			run(
				"work",
				result({ outcome: outcome({ status: "ready" }) }),
				git({ commitsAhead: 0 }),
			),
		).toEqual({
			stage: "in_progress",
			state: "needs_you",
			needsReason:
				"Reported ready, but git shows 0 commit(s) ahead of the base.",
		});
	});

	test("5d. work ready with zero commits and a merged head is done (sibling landed the fix)", () => {
		expect(
			run(
				"work",
				result({ outcome: outcome({ status: "ready" }) }),
				git({ commitsAhead: 0, integrated: true }),
			),
		).toEqual({ stage: "done", state: "idle", needsReason: null });
		// Without a merged head the zero-commit rejection still holds.
		expect(
			run(
				"work",
				result({ outcome: outcome({ status: "ready" }) }),
				git({ commitsAhead: 0, integrated: false }),
			),
		).toEqual({
			stage: "in_progress",
			state: "needs_you",
			needsReason:
				"Reported ready, but git shows 0 commit(s) ahead of the base.",
		});
	});

	test("5c. work ready with a dirty tree needs you", () => {
		expect(
			run(
				"work",
				result({ outcome: outcome({ status: "ready" }) }),
				git({ commitsAhead: 1, clean: false }),
			),
		).toEqual({
			stage: "in_progress",
			state: "needs_you",
			needsReason:
				"Reported ready, but git shows 1 commit(s) ahead of the base and uncommitted changes.",
		});
	});

	test("6. work answered with no commits is done", () => {
		expect(
			run(
				"work",
				result({ outcome: outcome({ status: "answered" }) }),
				git({ commitsAhead: 0 }),
			),
		).toEqual({
			stage: "done",
			state: "idle",
			needsReason: null,
		});
	});

	test("6b. work answered with uncommitted tracked changes needs you", () => {
		expect(
			run(
				"work",
				result({ outcome: outcome({ status: "answered" }) }),
				git({ commitsAhead: 3, clean: false }),
			),
		).toEqual({
			stage: "in_progress",
			state: "needs_you",
			needsReason:
				"Reported answered, but the branch has 3 commit(s) that were never integrated.",
		});
	});

	test("6c. answered with clean landable commits queues the merge unless research", () => {
		const answered = result({ outcome: outcome({ status: "answered" }) });
		const g = git({ commitsAhead: 2 });
		expect(run("work", answered, g)).toEqual({
			stage: "merging",
			state: "queued",
			needsReason: null,
		});
		// A dirty tree cannot prove the commits are landable: the rejection keeps winning.
		expect(
			run("work", answered, git({ commitsAhead: 2, clean: false })),
		).toEqual({
			stage: "in_progress",
			state: "needs_you",
			needsReason:
				"Reported answered, but the branch has 2 commit(s) that were never integrated.",
		});
		// Research cards never merge.
		expect(
			classify({
				kind: "work",
				result: answered,
				git: g,
				target: "origin/main",
				previousError: null,
				research: true,
			}),
		).toEqual({
			stage: "in_progress",
			state: "needs_you",
			needsReason:
				"Reported answered, but the branch has 2 commit(s) that were never integrated.",
		});
	});

	test("6d. work answered with an integrated head settles done (the tip is on the target)", () => {
		const answered = result({ outcome: outcome({ status: "answered" }) });
		// VELVET-124: a research card moved its branch to the target; all 47 commits
		// ahead are merged, so answered settles done instead of parking.
		expect(
			classify({
				kind: "work",
				result: answered,
				git: git({ commitsAhead: 47, integrated: true }),
				target: "origin/main",
				previousError: null,
				research: true,
			}),
		).toEqual({ stage: "done", state: "idle", needsReason: null });
		// The same settle holds without the research flag: nothing is left to integrate.
		expect(
			run("work", answered, git({ commitsAhead: 47, integrated: true })),
		).toEqual({ stage: "done", state: "idle", needsReason: null });
		// Without an integrated head the refusal keeps today's reason.
		expect(
			classify({
				kind: "work",
				result: answered,
				git: git({ commitsAhead: 2, integrated: false }),
				target: "origin/main",
				previousError: null,
				research: true,
			}),
		).toEqual({
			stage: "in_progress",
			state: "needs_you",
			needsReason:
				"Reported answered, but the branch has 2 commit(s) that were never integrated.",
		});
	});

	test("7. a work turn that reports integrated is rejected", () => {
		// Merging is the merge turn's job (rebase, gates, server push): a work turn's
		// integrated report is rejected regardless of what git shows (AGEN-33). A head
		// already on the target names the out-of-turn merge instead of the generic text.
		expect(
			run(
				"work",
				result({ outcome: outcome({ status: "integrated" }) }),
				git({ integrated: false }),
			),
		).toEqual({
			stage: "in_progress",
			state: "needs_you",
			needsReason: "Work turns do not merge; report ready.",
		});
		expect(
			run(
				"work",
				result({ outcome: outcome({ status: "integrated" }) }),
				git({ integrated: true }),
			),
		).toEqual({
			stage: "in_progress",
			state: "needs_you",
			needsReason:
				"Out-of-turn merge: the branch head is already on origin/main. A work turn never merges; report ready.",
		});
	});

	test("8. merge integrated verified against git", () => {
		expect(
			run(
				"merge",
				result({ outcome: outcome({ status: "integrated" }) }),
				git({ integrated: true }),
			),
		).toEqual({
			stage: "done",
			state: "idle",
			needsReason: null,
		});
		expect(
			run(
				"merge",
				result({ outcome: outcome({ status: "integrated" }) }),
				git({ integrated: false }),
			),
		).toEqual({
			stage: "merging",
			state: "needs_you",
			needsReason: "Reported integrated, but HEAD is not on origin/main.",
		});
		expect(
			classify({
				kind: "merge",
				result: result({ outcome: outcome({ status: "integrated" }) }),
				git: git(),
				target: null,
				previousError: null,
			}),
		).toEqual({
			stage: "merging",
			state: "needs_you",
			needsReason:
				"Reported integrated, but HEAD is not on the integration target.",
		});
	});

	test("9. merge ready/answered is unexpected", () => {
		expect(
			run("merge", result({ outcome: outcome({ status: "ready" }) })),
		).toEqual({
			stage: "merging",
			state: "needs_you",
			needsReason: 'Unexpected outcome "ready" in a merge turn.',
		});
		expect(
			run("merge", result({ outcome: outcome({ status: "answered" }) })),
		).toEqual({
			stage: "merging",
			state: "needs_you",
			needsReason: 'Unexpected outcome "answered" in a merge turn.',
		});
	});

	test("9a. merge superseded closes done with a follow-up id, parks without one", () => {
		expect(
			run(
				"merge",
				result({
					outcome: outcome({
						status: "superseded",
						summary: "main's flow covers it",
						followUp: "OTTR-1181",
					}),
				}),
			),
		).toEqual({ stage: "done", state: "idle", needsReason: null });
		const without = run(
			"merge",
			result({ outcome: outcome({ status: "superseded", summary: "gone" }) }),
		);
		expect(without).toEqual({
			stage: "merging",
			state: "needs_you",
			needsReason:
				"Reported superseded, but the report carries no follow-up card id. File the gap card with create_task, then reply and pass its id in followUp.",
		});
		expect(
			run(
				"merge",
				result({
					outcome: outcome({
						status: "superseded",
						summary: "gone",
						followUp: "   ",
					}),
				}),
			),
		).toEqual(without);
	});

	test("9b. a work turn's superseded report is rejected once", () => {
		expect(
			run(
				"work",
				result({ outcome: outcome({ status: "superseded", summary: "gone" }) }),
			),
		).toEqual({
			stage: "in_progress",
			state: "needs_you",
			needsReason: "Work turns do not close as superseded; report ready.",
		});
	});

	test("10. needs_you outcome prefers trimmed question, falls back to summary", () => {
		expect(
			run(
				"work",
				result({
					outcome: outcome({ status: "needs_you", question: "  Which key?  " }),
				}),
			),
		).toEqual({
			stage: "in_progress",
			state: "needs_you",
			needsReason: "Which key?",
			// The plain needs_you receipt may carry a tracked resume wait.
			resumeWaitOrigin: true,
		});
		expect(
			run(
				"merge",
				result({
					outcome: outcome({ status: "needs_you", summary: "conflict" }),
				}),
			),
		).toEqual({
			stage: "merging",
			state: "needs_you",
			needsReason: "conflict",
			resumeWaitOrigin: true,
		});
	});
});

describe("classify rate limit park (OTTR-1452)", () => {
	const run = (
		over: Partial<RunResult> = {},
		previousError: string | null = null,
		kind: TurnKind = "work",
	) =>
		classify({
			kind,
			result: result(over),
			git: git(),
			target: "origin/main",
			previousError,
		});

	/** CLIP-216's final error: the fallback provider's 429 with a 97-minute retry. */
	const anthropic429 = (waitMs: number): Partial<RunResult> => ({
		exitCode: 1,
		sawTerminalEnd: false,
		model: "anthropic/claude-sonnet-4",
		stderrTail: `429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account's rate limit."}} retry-after-ms=${waitMs}\n`,
	});

	test("a death at a provider rate limit parks with the timed wait, naming the served provider", () => {
		expect(run(anthropic429(5_851_000))).toEqual({
			stage: "in_progress",
			state: "needs_you",
			needsReason: `${RATE_LIMIT_PARK} (last served: anthropic): the error asks for a retry after 98 minutes. The board resumes the task when the wait ends. Reply to run it now, or cancel the card.`,
			rateLimitResumeMs: 5_851_000,
		});
		// A merge turn keeps the merging stage: the resume re-enters the merge turn.
		const merge = run(anthropic429(90_000), null, "merge");
		expect(merge.stage).toBe("merging");
		expect(merge.state).toBe("needs_you");
		expect(merge.rateLimitResumeMs).toBe(90_000);
		expect(merge.needsReason).toContain("2 minutes");
	});

	test("a death with no served provider parks without the provider name", () => {
		const next = run({
			exitCode: 1,
			sawTerminalEnd: false,
			stderrTail: "http 429 retry-after: 120\n",
		});
		expect(next.state).toBe("needs_you");
		expect(next.rateLimitResumeMs).toBe(120_000);
		expect(next.needsReason).toContain(`${RATE_LIMIT_PARK}:`);
		expect(next.needsReason).not.toContain("last served");
	});

	test("a second rate-limit death after a timed resume parks for a human", () => {
		const next = run(anthropic429(5_851_000), RATE_LIMIT_PARK);
		expect(next.state).toBe("needs_you");
		expect(next.rateLimitResumeMs).toBeUndefined();
		expect(next.needsReason).toBe(
			`${RATE_LIMIT_PARK} again after the timed resume. Reply to continue, or cancel the card.`,
		);
	});

	test("an outstanding ask keeps today's generic death park", () => {
		const next = run({
			...anthropic429(5_851_000),
			asked: [
				{
					question: "Which key rotates?",
					options: [],
					multi: false,
					recommended: null,
					text: true,
				},
			],
		});
		expect(next.state).toBe("needs_you");
		expect(next.rateLimitResumeMs).toBeUndefined();
		expect(next.needsReason).toContain("omp exited with code 1");
	});

	test("a usage-limit wording still queues the quota hold, even with a retry-after", () => {
		const next = run({
			exitCode: 1,
			sawTerminalEnd: false,
			model: "zai/glm-5.3-flash",
			providerError: "429 quota exhausted, retry-after-ms=5000",
		});
		expect(next.state).toBe("queued");
		expect(next.pendingPrompt).toBe(".");
		expect(next.rateLimitResumeMs).toBeUndefined();
	});

	test("a missing delay parks the generic death park", () => {
		const next = run({
			exitCode: 1,
			sawTerminalEnd: false,
			model: "zai/glm-5.3-flash",
			stderrTail:
				'429 {"error":{"type":"rate_limit_error","message":"too many requests"}}\n',
		});
		expect(next.state).toBe("needs_you");
		expect(next.rateLimitResumeMs).toBeUndefined();
		expect(next.needsReason).toContain("omp exited with code 1");
	});

	test("a delay over the 14-day cap parks the generic death park", () => {
		const next = run({
			exitCode: 1,
			sawTerminalEnd: false,
			providerError: "429 rate_limit_error retry-after-ms=1300000000000",
		});
		expect(next.state).toBe("needs_you");
		expect(next.rateLimitResumeMs).toBeUndefined();
		expect(next.needsReason).toContain("omp exited with code 1");
	});

	test("a zero delay parks with the wait: the window may end before the settle stamps", () => {
		const next = run(anthropic429(0));
		expect(next.state).toBe("needs_you");
		expect(next.rateLimitResumeMs).toBe(0);
	});

	test("a delay the agent quotes in its own report derives nothing", () => {
		// The run died after a needs_you report whose summary quotes the provider's
		// error; the run's own stderr and provider error carry no rate limit.
		const next = run({
			exitCode: 1,
			sawTerminalEnd: false,
			outcome: outcome({
				status: "needs_you",
				summary: "the provider sent 429 retry-after-ms=5000, give up",
			}),
		});
		expect(next.state).toBe("needs_you");
		expect(next.rateLimitResumeMs).toBeUndefined();
		expect(next.needsReason).toContain("omp exited with code 1");
	});
});

describe("classify rate limit retry (OTTR-1801)", () => {
	const ERROR =
		"Retry budget exhausted after 10 retries: 429 Rate limit reached for requests (type=1302)";

	const run = (
		over: Partial<RunResult> = {},
		retries = 0,
		kind: TurnKind = "work",
	) =>
		classify({
			kind,
			result: result(over),
			git: git(),
			target: "origin/main",
			previousError: null,
			rateLimitRetries: retries,
		});

	const died = (stderrTail = `error: ${ERROR}\n`): Partial<RunResult> => ({
		exitCode: 1,
		sawTerminalEnd: false,
		model: "zai/glm-5.3-flash",
		stderrTail,
	});

	const reason = (wait: string, n: number) =>
		`${RATE_LIMIT_RETRY} (last served: zai): ${ERROR}. The board runs it again in ${wait} (automatic retry ${n} of 3). Reply to run it now, or cancel the card.`;

	const generic = (cause: string) => ({
		stage: "in_progress" as const,
		state: "needs_you" as const,
		needsReason: `omp exited with code 1 before finishing: ${cause}.`,
	});

	test("a rate-limit death with no named delay parks with a growing timed retry", () => {
		for (const [retries, ms, wait] of [
			[0, 300_000, "5 minutes"],
			[1, 900_000, "15 minutes"],
			[2, 2_700_000, "45 minutes"],
		] as const) {
			expect(run(died(), retries)).toEqual({
				stage: "in_progress",
				state: "needs_you",
				needsReason: reason(wait, retries + 1),
				rateLimitResumeMs: ms,
			});
		}
	});

	test("a merge turn keeps the merging stage", () => {
		expect(run(died(), 0, "merge")).toEqual({
			stage: "merging",
			state: "needs_you",
			needsReason: reason("5 minutes", 1),
			rateLimitResumeMs: 300_000,
		});
	});

	test("after 3 retries the generic death park returns", () => {
		expect(run(died(), 3)).toEqual(generic(ERROR));
	});

	test("the provider error alone starts a retry, without a served provider", () => {
		expect(
			run({
				exitCode: 1,
				sawTerminalEnd: false,
				model: null,
				stderrTail: "",
				providerError: "429 Rate limit reached for requests (type=1302)",
			}),
		).toEqual({
			stage: "in_progress",
			state: "needs_you",
			needsReason: `${RATE_LIMIT_RETRY}: 429 Rate limit reached for requests (type=1302). The board runs it again in 5 minutes (automatic retry 1 of 3). Reply to run it now, or cancel the card.`,
			rateLimitResumeMs: 300_000,
		});
	});

	test("another death line keeps the generic park, even after an earlier 429 line", () => {
		expect(
			run(died("429 Rate limit reached\nerror: socket hang up\n")),
		).toEqual(generic("socket hang up"));
	});

	test("a different failure at the end of stderr wins over an earlier provider 429", () => {
		const drained =
			"omp: `omp launch` ended before completing: the event loop drained while it was still pending (rerun with PI_DEBUG_STARTUP=1 to see the last phase reached)";
		for (const [line, cause] of [
			["error: socket hang up", "socket hang up"],
			[drained, drained],
		] as const) {
			expect(run({ ...died(`${line}\n`), providerError: ERROR })).toEqual(
				generic(cause),
			);
		}
	});

	test("omp's notice lines on stderr do not hide the provider 429", () => {
		const notices = [
			'Warning: MCP server "chrome-devtools" failed to connect: MCP subprocess closed stdout; its tools are unavailable for this run.',
			"Note: plan.defaultOnStartup is ignored in print mode.",
			"Still starting after 10s — phase: readPipedInput",
			"  logs: /root/.omp/logs/omp.log · re-run with PI_DEBUG_STARTUP=1 for streaming phase markers",
			"Reading prompt from piped stdin (waiting for EOF; Ctrl+C to abort)…",
		];
		expect(
			run({ ...died(`${notices.join("\n")}\n`), providerError: ERROR }),
		).toEqual({
			stage: "in_progress",
			state: "needs_you",
			needsReason: reason("5 minutes", 1),
			rateLimitResumeMs: 300_000,
		});
	});

	test("a needs_you report keeps the generic park", () => {
		expect(
			run({ ...died(), outcome: outcome({ status: "needs_you" }) }),
		).toEqual(generic(ERROR));
	});

	test("an outstanding ask keeps the generic park", () => {
		expect(
			run({
				...died(),
				asked: [
					{
						question: "Which key rotates?",
						options: [],
						multi: false,
						recommended: null,
						text: true,
					},
				],
			}),
		).toEqual(generic(ERROR));
	});

	test("an absent retry count never starts a retry", () => {
		expect(
			classify({
				kind: "work",
				result: result(died()),
				git: git(),
				target: "origin/main",
				previousError: null,
			}),
		).toEqual(generic(ERROR));
	});

	test("a named delay over the 14-day cap keeps the generic park", () => {
		const cause = `${ERROR} retry-after-ms=1300000000000`;
		expect(run(died(`error: ${cause}\n`))).toEqual(generic(cause));
	});

	test("a named delay stays on the rate-limit park path", () => {
		const next = run(died(`error: ${ERROR} retry-after-ms=60000\n`));
		expect(next.needsReason?.startsWith(RATE_LIMIT_PARK)).toBe(true);
		expect(next.rateLimitResumeMs).toBe(60_000);
	});

	test("a usage-limit wording still queues the quota hold", () => {
		const next = run({
			exitCode: 1,
			sawTerminalEnd: false,
			model: "zai/glm-5.3-flash",
			providerError: "429 Rate limit reached: quota exhausted",
		});
		expect(next.state).toBe("queued");
		expect(next.rateLimitResumeMs).toBeUndefined();
	});

	test("rateLimitRetries ignores the settling turn", () => {
		const retry = { outcome: null, error: `${RATE_LIMIT_RETRY}: x` };
		expect(rateLimitRetries([retry])).toBe(0);
		expect(rateLimitRetries([retry, retry, retry])).toBe(2);
		expect(rateLimitRetries([retry, { outcome: "ready", error: null }])).toBe(
			1,
		);
	});

	test("rateLimitRetries counts the retry parks since the last reported outcome", async () => {
		const row = fc.record({
			outcome: fc.constantFrom(null, "needs_you" as const, "ready" as const),
			error: fc.constantFrom(
				null,
				`${RATE_LIMIT_RETRY}: x`,
				"omp exited with code 1 before finishing: 429 Rate limit reached.",
				`x ${RATE_LIMIT_RETRY}`,
				"cancelled",
			),
		});
		await fc.assert(
			fc.property(fc.array(row), (turns) => {
				const earlier = turns.slice(0, -1);
				const reported = earlier.findLastIndex((t) => t.outcome !== null);
				const expected = earlier
					.slice(reported + 1)
					.filter((t) => t.error?.startsWith(RATE_LIMIT_RETRY)).length;
				expect(rateLimitRetries(turns)).toBe(expected);
			}),
		);
	});
});

describe("classify grill", () => {
	const grillRun = (over: Partial<RunResult> = {}, g = git()) =>
		classify({
			kind: "work",
			result: result(over),
			git: g,
			target: "origin/main",
			previousError: null,
			grill: true,
		});

	test("a ready report marks the item grilled: backlog, idle", () => {
		expect(grillRun({ outcome: outcome() })).toEqual({
			stage: "backlog",
			state: "idle",
			needsReason: null,
		});
	});

	test("an answered report also settles backlog idle", () => {
		expect(grillRun({ outcome: outcome({ status: "answered" }) })).toEqual({
			stage: "backlog",
			state: "idle",
			needsReason: null,
		});
	});

	test("killed stays a needs_you in backlog", () => {
		expect(grillRun({ killed: true, exitCode: 1 })).toEqual({
			stage: "backlog",
			state: "needs_you",
			needsReason: "Stopped by the tracker.",
		});
	});

	test("an ask surfaces needs_you with the questions, stage backlog", () => {
		const next = grillRun({
			outcome: null,
			asked: [
				{
					question: "Which scope?",
					options: [],
					multi: false,
					recommended: null,
					text: true,
				},
			],
		});
		expect(next.stage).toBe("backlog");
		expect(next.state).toBe("needs_you");
	});

	test("a ready report with no receipt (outcome null) stays needs_you in backlog", () => {
		// ponytail: outcome null with landable commits is the receipt-down path; a grill card
		// has no branch, so it cannot prove anything — belt the merging line instead.
		expect(
			grillRun({ outcome: null }, git({ commitsAhead: 0, clean: true })),
		).toEqual({
			stage: "backlog",
			state: "needs_you",
			needsReason: "The agent finished without calling report_outcome.",
		});
	});

	test("landable commits never send a grill to merging", () => {
		// ready with git commits ahead and clean: a work turn would take the merging path.
		expect(grillRun({ outcome: outcome() })).toEqual({
			stage: "backlog",
			state: "idle",
			needsReason: null,
		});
		// outcome null too: the belted oc-null merging rule holds.
		expect(grillRun({ outcome: null })).toEqual({
			stage: "backlog",
			state: "needs_you",
			needsReason: "The agent finished without calling report_outcome.",
		});
	});
});

describe("applyEvent", () => {
	const feed = (s: EventState, ...list: unknown[]): void => {
		for (const ev of list) applyEvent(s, ev);
	};
	const reportStart = (id: string, args: unknown) => ({
		type: "tool_execution_start",
		toolName: "report_outcome",
		toolCallId: id,
		args,
	});
	const reportEnd = (id: string, isError: boolean, text: string) => ({
		type: "tool_execution_end",
		toolName: "report_outcome",
		toolCallId: id,
		isError,
		result: { content: [{ type: "text", text }] },
	});
	const proposeStart = (id: string, args: unknown) => ({
		type: "tool_execution_start",
		toolName: "propose_task",
		toolCallId: id,
		args,
	});
	const RETRO_RECORDED =
		"Recorded. Ottr files it as a held card when this retro ends.";
	const proposeEnd = (id: string, isError = false, text = RETRO_RECORDED) => ({
		type: "tool_execution_end",
		toolName: "propose_task",
		toolCallId: id,
		isError,
		result: { content: [{ type: "text", text }] },
	});

	test("a report with one wrong-shaped reason keeps its outcome and its dependencies", () => {
		const s = newEventState();
		const report = {
			status: "needs_you",
			summary: "holding",
			dependsOn: ["OTTR-1"],
		};
		const dependsWhy = { "OTTR-1": { kind: "order", text: 5 } };
		feed(
			s,
			reportStart("r1", { ...report, dependsWhy }),
			reportEnd("r1", false, "ok"),
		);
		expect(s.outcome).toMatchObject(report);
	});

	test("a propose_task call is captured with its model when it ends; the last succeeded call wins", () => {
		const s = newEventState();
		// A start alone records nothing: the end event decides the call.
		feed(
			s,
			proposeStart("p1", { prompt: "Add tests for X", model: "zai/glm" }),
		);
		expect(s.proposed).toBeNull();
		feed(s, proposeEnd("p1"));
		expect(s.proposed).toEqual({
			prompt: "Add tests for X",
			model: "zai/glm",
			summary: null,
			project: null,
		});
		// A second succeeded call replaces the recorded proposal (OTTR-1713): the
		// retro end files one card, and it carries the last call's text.
		feed(s, proposeStart("p2", { prompt: "Second proposal" }));
		feed(s, proposeEnd("p2"));
		expect(s.proposed?.prompt).toBe("Second proposal");
	});

	test("a refused propose_task call never records; the retry after an unknown project does", () => {
		const s = newEventState();
		feed(
			s,
			proposeStart("p1", { prompt: "Fix it", project: "no-such-project" }),
			proposeEnd(
				"p1",
				false,
				'Error: unknown project "no-such-project". Known projects: alate, agent-data. Propose again with one of these projects, or without one.',
			),
		);
		expect(s.proposed).toBeNull();
		expect(s.recorded).toHaveLength(0);
		// The extension's retry with a listed project is the call that counts.
		feed(
			s,
			proposeStart("p2", { prompt: "Fix it", project: " agent-data " }),
			proposeEnd("p2"),
		);
		expect(s.proposed).toEqual({
			prompt: "Fix it",
			model: null,
			summary: null,
			project: "agent-data",
		});
		// An errored end refuses the call even without the Error: text.
		const t = newEventState();
		feed(t, proposeStart("p1", { prompt: "Fix it" }), proposeEnd("p1", true));
		expect(t.proposed).toBeNull();
		expect(t.recorded).toHaveLength(0);
		// A refused second call after a recorded proposal leaves the record: the
		// invalid retry must not clobber the proposal the retro end files.
		const u = newEventState();
		feed(u, proposeStart("p1", { prompt: "First" }), proposeEnd("p1"));
		feed(
			u,
			proposeStart("p2", { prompt: "Bad second" }),
			proposeEnd("p2", false, "Error: the prompt needs an Acceptance section."),
		);
		expect(u.proposed?.prompt).toBe("First");
		expect(u.recorded).toHaveLength(1);
	});

	// OTTR-863: omp emits only the outer `eval` tool events for an eval-kernel call;
	// a nested `tool.propose_task`/`tool.report_outcome` ride no tool_execution events.
	// The guard that refuses those calls lives in the extension (tracker.ts), whose
	// tests separate before and after. This test pins the recorded ground truth the
	// path decision rests on: feed the real recorded run (src/fixtures/eval-bridge-stream.jsonl,
	// captured live from omp 18.15.0 with the guarded extension) and check the parser
	// reads the direct retry's outcome but nothing from the eval window. It also pins
	// the boundary the parser must never cross: the eval cell output is agent text,
	// and a quoted marker line would forge findings, so no eval-output text parse.
	test("the recorded eval-bridge run: the direct retry records, the eval window records nothing", async () => {
		const fixture = await Bun.file(
			join(import.meta.dir, "fixtures", "eval-bridge-stream.jsonl"),
		).text();
		const lines = fixture
			.split("\n")
			.map((l) => l.trim())
			.filter((l) => l !== "");
		// The recording's tool events: one eval pair and one DIRECT report_outcome pair.
		// A nested propose_task/report_outcome event would mean omp changed the bridge;
		// the refusal guard and this fixture must then be revisited together.
		const toolNames = lines
			.map((l) => {
				const e = JSON.parse(l) as { type?: string; toolName?: string };
				return e.type?.startsWith("tool_execution") ? e.toolName : null;
			})
			.filter((n) => n !== null);
		expect([...new Set(toolNames)].sort()).toEqual(["eval", "report_outcome"]);
		const s = newEventState();
		for (const l of lines) feed(s, JSON.parse(l));
		// Nothing from the eval window: the two nested propose_task calls and the
		// nested report_outcome ride no events, refused or not.
		expect(s.recorded).toHaveLength(0);
		expect(s.proposed).toBeNull();
		// The agent's DIRECT retry after the refusals is the call the board reads.
		expect(s.outcome?.status).toBe("answered");
		expect(s.outcome?.summary).toContain(
			"Ran the requested eval routing probe",
		);
		// What the agent saw in the recording: the real bridge wraps each nested
		// result as a {text, details} object, and the refusal texts ride in the
		// eval result. Descriptive of the recording, not a guard check.
		const evalEnd = lines
			.map(
				(l) =>
					JSON.parse(l) as {
						type?: string;
						toolName?: string;
						result?: unknown;
					},
			)
			.find(
				(e) => e.type === "tool_execution_end" && e.toolName === "eval",
			) as {
			result: { content: { type: string; text: string }[] };
		};
		const resultText = evalEnd.result.content
			.filter((p) => p.type === "text")
			.map((p) => p.text)
			.join("");
		expect(resultText).toContain(
			"Call propose_task directly, not through eval",
		);
		expect(resultText).toContain(
			"Call report_outcome directly, not through eval",
		);
	});

	test("a blank-project refusal drops the call; the retry without a project files on the own project", () => {
		const s = newEventState();
		feed(
			s,
			proposeStart("p1", { prompt: "Fix it", project: "   " }),
			proposeEnd(
				"p1",
				false,
				"Error: project must be a non-empty string when given.",
			),
		);
		expect(s.proposed).toBeNull();
		feed(s, proposeStart("p2", { prompt: "Fix it" }), proposeEnd("p2"));
		expect(s.proposed).toEqual({
			prompt: "Fix it",
			model: null,
			summary: null,
			project: null,
		});
	});

	test("propose_task without a non-empty prompt or before any call leaves proposed null; a bad call does not block a later good one", () => {
		const s = newEventState();
		feed(s, proposeStart("p1", { prompt: "" }), proposeEnd("p1"));
		expect(s.proposed).toBeNull();
		feed(s, proposeStart("p2", { prompt: "Good" }), proposeEnd("p2"));
		expect(s.proposed).toEqual({
			prompt: "Good",
			model: null,
			summary: null,
			project: null,
		});
	});

	test("a propose_task project names the filing project; blank or non-string stays null", () => {
		const s = newEventState();
		feed(
			s,
			proposeStart("p1", { prompt: "P", project: "  agent-data  " }),
			proposeEnd("p1"),
		);
		expect(s.proposed).toEqual({
			prompt: "P",
			model: null,
			summary: null,
			project: "agent-data",
		});
		const t = newEventState();
		feed(t, proposeStart("p1", { prompt: "P", project: 42 }), proposeEnd("p1"));
		expect(t.proposed?.project).toBeNull();
	});

	test("a propose_task productionCheck rides raw on the proposal; the settle parses it", () => {
		const check = { kind: "log", pattern: "ENOSPC" };
		const s = newEventState();
		feed(
			s,
			proposeStart("p1", { prompt: "P", productionCheck: check }),
			proposeEnd("p1"),
		);
		expect(s.proposed).toEqual({
			prompt: "P",
			model: null,
			summary: null,
			project: null,
			productionCheck: check,
		});
	});

	test("a model-less or non-string model propose becomes null", () => {
		const s = newEventState();
		feed(s, proposeStart("p1", { prompt: "P", model: 42 }), proposeEnd("p1"));
		expect(s.proposed).toEqual({
			prompt: "P",
			model: null,
			summary: null,
			project: null,
		});
	});

	test("all five summary fields are captured, trimmed", () => {
		const s = newEventState();
		feed(
			s,
			proposeStart("p1", {
				prompt: "P",
				whatChanges: "  edit src/prompts.ts  ",
				why: " OTTR-1 duplicated text ",
				gain: " 200 characters per card ",
				risk: " none found ",
				check: " bun test ",
			}),
			proposeEnd("p1"),
		);
		expect(s.proposed?.summary).toEqual({
			whatChanges: "edit src/prompts.ts",
			why: "OTTR-1 duplicated text",
			gain: "200 characters per card",
			risk: "none found",
			check: "bun test",
		});
	});

	test("a decision rides in the summary and on the proposal, and survives a missing summary field", () => {
		const full = newEventState();
		const fields = { prompt: "P", whatChanges: "w", why: "y", gain: "g" };
		feed(
			full,
			proposeStart("p1", { ...fields, check: "c", decision: " pick A or B " }),
			proposeEnd("p1"),
		);
		expect(full.proposed?.decision).toBe("pick A or B");
		expect(full.proposed?.summary?.decision).toBe("pick A or B");
		// check missing: no summary, but the decision still holds the card.
		const partial = newEventState();
		feed(
			partial,
			proposeStart("p1", { ...fields, decision: "pick A or B" }),
			proposeEnd("p1"),
		);
		expect(partial.proposed?.summary).toBeNull();
		expect(partial.proposed?.decision).toBe("pick A or B");
		// A blank decision is none.
		const blank = newEventState();
		feed(
			blank,
			proposeStart("p1", { ...fields, check: "c", decision: "  " }),
			proposeEnd("p1"),
		);
		expect(blank.proposed?.decision).toBeUndefined();
		expect(blank.proposed?.summary?.decision).toBeUndefined();
	});

	test("an absent or non-string risk defaults to none found", () => {
		const s = newEventState();
		feed(
			s,
			proposeStart("p1", {
				prompt: "P",
				whatChanges: "w",
				why: "y",
				gain: "g",
				check: "c",
				risk: 42,
			}),
			proposeEnd("p1"),
		);
		expect(s.proposed?.summary).toEqual({
			whatChanges: "w",
			why: "y",
			gain: "g",
			risk: "none found",
			check: "c",
		});
	});

	test("a missing or empty required summary field yields summary null", () => {
		const s = newEventState();
		feed(
			s,
			proposeStart("p1", {
				prompt: "P",
				whatChanges: "w",
				why: "y",
				gain: "g",
			}),
			proposeEnd("p1"),
		);
		expect(s.proposed?.summary).toBeNull();
		feed(
			s,
			proposeStart("p2", {
				prompt: "Q",
				whatChanges: "w",
				why: "  ",
				gain: "g",
				check: "c",
			}),
			proposeEnd("p2"),
		);
		// The last succeeded call is the proposal; a blank why stores no summary.
		expect(s.proposed?.summary).toBeNull();
	});

	test("a summary field over 400 characters is capped at 399 plus an ellipsis", () => {
		const s = newEventState();
		feed(
			s,
			proposeStart("p1", {
				prompt: "P",
				whatChanges: "w",
				why: "y",
				gain: "g".repeat(500),
				check: "c",
			}),
			proposeEnd("p1"),
		);
		expect(s.proposed?.summary?.gain).toBe(`${"g".repeat(399)}…`);
		expect(s.proposed?.summary?.gain).toHaveLength(400);
	});

	test("a non-string required summary field counts as absent", () => {
		const s = newEventState();
		feed(
			s,
			proposeStart("p1", {
				prompt: "P",
				whatChanges: "w",
				why: { note: "y" },
				gain: "g",
				check: "c",
			}),
			proposeEnd("p1"),
		);
		expect(s.proposed?.summary).toBeNull();
	});

	test("review-mode recorded findings carry no summary", () => {
		const s = newEventState();
		feed(
			s,
			proposeStart("p1", {
				prompt: "F",
				rank: 1,
				whatChanges: "w",
				why: "y",
				gain: "g",
				risk: "r",
				check: "c",
			}),
			proposeEnd("p1"),
		);
		expect(s.recorded).toEqual([
			{ prompt: "F", model: null, rank: 1, security: null },
		]);
	});

	test("a review's propose_task calls all land in recorded, with rank and security", () => {
		const s = newEventState();
		const REVIEW_RECORDED =
			"Recorded. Ottr checks the best findings with a second model when this review ends, and files the ones that pass as cards.";
		feed(
			s,
			proposeStart("p1", { prompt: "First", rank: 1, security: "critical" }),
			proposeEnd("p1", false, REVIEW_RECORDED),
			proposeStart("p2", { prompt: "Second", rank: 2 }),
			proposeEnd("p2", false, REVIEW_RECORDED),
		);
		expect(s.recorded).toEqual([
			{ prompt: "First", model: null, rank: 1, security: "critical" },
			{ prompt: "Second", model: null, rank: 2, security: null },
		]);
		// Retro semantics keep the last valid call as the proposal (OTTR-1713);
		// a review run's value stays unread — the settle files `recorded`.
		expect(s.proposed).toEqual({
			prompt: "Second",
			model: null,
			summary: null,
			project: null,
		});
	});

	test("a bad rank, a fractional rank, and an unknown security fall back to null", () => {
		const s = newEventState();
		feed(
			s,
			proposeStart("p1", { prompt: "P", rank: 0, security: "low" }),
			proposeEnd("p1"),
			proposeStart("p2", { prompt: "Q", rank: 1.5 }),
			proposeEnd("p2"),
		);
		expect(s.recorded).toEqual([
			{ prompt: "P", model: null, rank: null, security: null },
			{ prompt: "Q", model: null, rank: null, security: null },
		]);
	});

	test("a bad prompt call records nothing, a later good one still lands", () => {
		const s = newEventState();
		feed(
			s,
			proposeStart("p1", { prompt: "" }),
			proposeEnd(
				"p1",
				false,
				"Error: prompt must be a string of 1-20000 characters (trimmed).",
			),
			proposeStart("p2", { prompt: "Good", rank: 3 }),
			proposeEnd("p2"),
		);
		expect(s.recorded).toEqual([
			{ prompt: "Good", model: null, rank: 3, security: null },
		]);
	});

	test("createRunSink() fires onRecorded per propose_task finding, in order, before the run resolves", () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-sink-"));
		try {
			const recorded: RecordedFinding[] = [];
			const sink = createRunSink({
				logPath: join(dir, "run.log"),
				dataRoot: dir,
				onRecorded: (finding) => {
					recorded.push(finding);
				},
			});
			sink.line(
				JSON.stringify({
					type: "tool_execution_start",
					toolName: "propose_task",
					toolCallId: "p1",
					args: { prompt: "First", model: "", rank: 1, security: "critical" },
				}),
			);
			sink.line(
				JSON.stringify({
					type: "tool_execution_end",
					toolName: "propose_task",
					toolCallId: "p1",
					isError: false,
					result: {
						content: [
							{
								type: "text",
								text: "Recorded. Ottr checks the best findings with a second model when this review ends, and files the ones that pass as cards.",
							},
						],
					},
				}),
			);
			// An unrelated event line between findings must not change the order.
			sink.line(
				JSON.stringify({
					type: "agent_end",
					isTerminal: false,
					messages: [
						{ role: "assistant", content: [{ type: "text", text: "note" }] },
					],
				}),
			);
			sink.line(
				JSON.stringify({
					type: "tool_execution_start",
					toolName: "propose_task",
					toolCallId: "p2",
					args: { prompt: "Second", model: "m2", rank: 0, security: "low" },
				}),
			);
			sink.line(
				JSON.stringify({
					type: "tool_execution_end",
					toolName: "propose_task",
					toolCallId: "p2",
					isError: false,
					result: {
						content: [
							{
								type: "text",
								text: "Recorded. Ottr checks the best findings with a second model when this review ends, and files the ones that pass as cards.",
							},
						],
					},
				}),
			);
			// An empty prompt and a missing prompt fire nothing.
			sink.line(
				JSON.stringify({
					type: "tool_execution_start",
					toolName: "propose_task",
					toolCallId: "p3",
					args: { prompt: "" },
				}),
			);
			sink.line(
				JSON.stringify({
					type: "tool_execution_end",
					toolName: "propose_task",
					toolCallId: "p3",
					isError: false,
					result: {
						content: [
							{
								type: "text",
								text: "Recorded. Ottr checks the best findings with a second model when this review ends, and files the ones that pass as cards.",
							},
						],
					},
				}),
			);
			sink.line(
				JSON.stringify({
					type: "tool_execution_start",
					toolName: "propose_task",
					toolCallId: "p4",
					args: { rank: 2 },
				}),
			);
			sink.line(
				JSON.stringify({
					type: "tool_execution_end",
					toolName: "propose_task",
					toolCallId: "p4",
					isError: false,
					result: {
						content: [
							{
								type: "text",
								text: "Recorded. Ottr checks the best findings with a second model when this review ends, and files the ones that pass as cards.",
							},
						],
					},
				}),
			);
			sink.line(
				JSON.stringify({
					type: "tool_execution_start",
					toolName: "propose_task",
					toolCallId: "p5",
					args: { prompt: "Third", rank: 1.5 },
				}),
			);
			sink.line(
				JSON.stringify({
					type: "tool_execution_end",
					toolName: "propose_task",
					toolCallId: "p5",
					isError: false,
					result: {
						content: [
							{
								type: "text",
								text: "Recorded. Ottr checks the best findings with a second model when this review ends, and files the ones that pass as cards.",
							},
						],
					},
				}),
			);
			sink.line(
				JSON.stringify({
					type: "agent_end",
					isTerminal: true,
					messages: [
						{ role: "assistant", content: [{ type: "text", text: "done" }] },
					],
				}),
			);
			const r = sink.result({
				exitCode: 0,
				killed: false,
				stderrTail: sink.tail(),
				dispatch: "local, argv 6, cwd d, pid 1, 2s",
			});
			expect(r.exitCode).toBe(0);
			expect(recorded).toEqual([
				{ prompt: "First", model: null, rank: 1, security: "critical" },
				{ prompt: "Second", model: "m2", rank: null, security: null },
				{ prompt: "Third", model: null, rank: null, security: null },
			]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a. errored bash end with approval text flags approvalRefused even when not remembered", () => {
		const s = newEventState();
		feed(
			s,
			{
				type: "tool_execution_start",
				toolName: "bash",
				toolCallId: "b1",
				args: { command: "ls" },
			},
			{
				type: "tool_execution_end",
				toolName: "bash",
				toolCallId: "b1",
				isError: true,
				result: {
					content: [
						{
							type: "text",
							text: `Tool "bash" ${APPROVAL_REFUSAL}.\nOptions: ...`,
						},
					],
				},
			},
		);
		expect(s.approvalRefused).toBe(true);
	});

	test("b. successful report_outcome end sets outcome", () => {
		const s = newEventState();
		const args = { status: "ready", summary: "done" };
		feed(s, reportStart("r1", args), reportEnd("r1", false, "ok"));
		expect(s.outcome).toEqual({ status: "ready", summary: "done" });
	});

	test("direct report_outcome preserves screenshots and videos", () => {
		const s = newEventState();
		const args: Outcome = {
			status: "ready",
			summary: "done",
			shots: ["shots/frame.png"],
			videos: [{ path: "shots/clip.webm", description: "The camera turns." }],
		};
		feed(s, reportStart("r1", args), reportEnd("r1", false, "ok"));
		expect(s.outcome).toEqual(args);
	});

	test("direct report_outcome ignores malformed videos on a successful end event", () => {
		const s = newEventState();
		feed(
			s,
			reportStart("r1", {
				status: "ready",
				summary: "done",
				videos: [{ path: "shots/clip.webm", description: "" }],
			}),
			reportEnd("r1", false, "ok"),
		);
		expect(s.outcome).toBeNull();
	});

	test("c. errored report_outcome end leaves outcome null", () => {
		const s = newEventState();
		feed(
			s,
			reportStart("r1", { status: "ready", summary: "done" }),
			reportEnd("r1", true, "boom"),
		);
		expect(s.outcome).toBeNull();
		expect(s.approvalRefused).toBe(false);
	});

	test("d. invalid status in report_outcome args is ignored", () => {
		const s = newEventState();
		feed(
			s,
			reportStart("r1", { status: "bogus", summary: "x" }),
			reportEnd("r1", false, "ok"),
		);
		expect(s.outcome).toBeNull();
	});

	test("e. terminal agent_end sets sawTerminalEnd and finalText from last assistant text parts", () => {
		const s = newEventState();
		feed(s, {
			type: "agent_end",
			isTerminal: true,
			messages: [
				{ role: "user", content: [{ type: "text", text: "hi" }] },
				{
					role: "assistant",
					content: [
						{ type: "text", text: "part1" },
						{ type: "text", text: "part2" },
					],
				},
			],
		});
		expect(s.sawTerminalEnd).toBe(true);
		expect(s.finalText).toBe("part1part2");
	});

	test("f. a later valid report_outcome replaces an earlier one", () => {
		const s = newEventState();
		feed(
			s,
			reportStart("r1", { status: "ready", summary: "first" }),
			reportEnd("r1", false, "ok"),
			reportStart("r2", { status: "answered", summary: "second" }),
			reportEnd("r2", false, "ok"),
		);
		expect(s.outcome).toEqual({ status: "answered", summary: "second" });
	});

	test("g. first session event sets sessionId, a second one does not change it", () => {
		const s = newEventState();
		expect(applyEvent(s, { type: "session", id: "s1" })).toEqual({
			sessionStarted: "s1",
		});
		expect(s.sessionId).toBe("s1");
		expect(applyEvent(s, { type: "session", id: "s2" })).toEqual({});
		expect(s.sessionId).toBe("s1");
	});

	test("h. assistant message_start captures provider/model, later ones win", () => {
		const s = newEventState();
		expect(s.model).toBeNull();
		feed(
			s,
			{
				type: "message_start",
				message: {
					role: "assistant",
					content: [],
					provider: "zai",
					model: "glm-5.3-flash",
				},
			},
			{
				type: "message_start",
				message: {
					role: "user",
					content: [],
					provider: "other",
					model: "ignored",
				},
			},
			{
				type: "message_start",
				message: {
					role: "assistant",
					content: [],
					provider: "openai",
					model: "gpt-5",
				},
			},
		);
		expect(s.model).toBe("openai/gpt-5");
	});

	test("i. assistant message_start without provider keeps bare model, junk is ignored", () => {
		const s = newEventState();
		feed(
			s,
			{
				type: "message_start",
				message: { role: "assistant", content: [], model: "glm-5.3-flash" },
			},
			{
				type: "message_start",
				message: { role: "assistant", content: [], model: "" },
			},
			{
				type: "message_start",
				message: { role: "assistant", content: [], model: 42 },
			},
			{ type: "message_start", message: "nope" },
			{ type: "message_start" },
		);
		expect(s.model).toBe("glm-5.3-flash");
	});

	test("provider errors ignore other roles and clear after a successful retry", () => {
		const s = newEventState();
		const failed = {
			role: "assistant",
			stopReason: "error",
			errorMessage: "429 quota exhausted",
		};
		feed(s, { type: "message_end", message: failed });
		expect(s.providerError).toBe("429 quota exhausted");
		feed(s, {
			type: "message_end",
			message: {
				...failed,
				role: "toolResult",
				errorMessage: "not a provider",
			},
		});
		expect(s.providerError).toBe("429 quota exhausted");
		feed(s, {
			type: "message_end",
			message: { role: "assistant", stopReason: "toolUse" },
		});
		expect(s.providerError).toBeNull();
		feed(s, {
			type: "message_end",
			message: { ...failed, errorMessage: { message: "malformed" } },
		});
		expect(s.providerError).toBeNull();
	});

	test("j. report_outcome through the xd:// device takes its args from the end event's details", () => {
		// Shape recorded from omp's JSON stream on 2026-09-27: the `write` tool carries the call.
		const start = {
			type: "tool_execution_start",
			toolName: "write",
			toolCallId: "w1",
			args: { path: "xd://report_outcome", content: "{}" },
		};
		const end = (isError: boolean, tool: string, args: unknown) => ({
			type: "tool_execution_end",
			toolName: "write",
			toolCallId: "w1",
			isError,
			result: {
				content: [{ type: "text", text: "Outcome recorded" }],
				details: { xdev: { tool, mode: "execute", args } },
			},
		});
		const outcomeAfter = (ev: unknown) => {
			const s = newEventState();
			feed(s, start, ev);
			return s.outcome;
		};
		const args: Outcome = {
			status: "ready",
			summary: "done",
			shots: ["shots/frame.png"],
			videos: [{ path: "shots/clip.mp4", description: "The camera turns." }],
		};
		expect(outcomeAfter(end(false, "report_outcome", args))).toEqual(args);
		expect(
			outcomeAfter(
				end(true, "report_outcome", { status: "ready", summary: "done" }),
			),
		).toBeNull();
		expect(
			outcomeAfter(
				end(false, "report_outcome", { status: "bogus", summary: "x" }),
			),
		).toBeNull();
		expect(
			outcomeAfter(
				end(false, "ast_edit", { status: "ready", summary: "done" }),
			),
		).toBeNull();
	});

	test("k. ask tool_execution_start is normalized onto the state, the first usable ask wins", () => {
		const s = newEventState();
		feed(
			s,
			{
				type: "tool_execution_start",
				toolName: "ask",
				toolCallId: "a1",
				args: { questions: [{ question: "Q1?", options: [{ label: "a" }] }] },
			},
			{
				type: "tool_execution_start",
				toolName: "ask",
				toolCallId: "a2",
				args: {
					questions: [
						{
							question: "Q2?",
							options: [{ label: "b" }, { label: "c", description: "best" }],
							multi: true,
							recommended: 9,
						},
					],
				},
			},
		);
		// The extension refuses the second ask, so Q1 is the one waiting for an answer;
		// surfacing Q2 would resume a session that expects Q1's answer.
		expect(s.asked).toEqual([
			{
				question: "Q1?",
				options: [{ label: "a" }],
				multi: false,
				recommended: null,
				text: false,
			},
		]);
	});

	test("l. malformed ask args and the task tool never take the ask slot", () => {
		const s = newEventState();
		feed(
			s,
			{
				type: "tool_execution_start",
				toolName: "ask",
				toolCallId: "a1",
				args: { questions: "nope" },
			},
			{
				type: "tool_execution_start",
				toolName: "ask",
				toolCallId: "a2",
				args: {},
			},
			{
				type: "tool_execution_start",
				toolName: "task",
				toolCallId: "a3",
				args: { questions: [{ question: "Q?", options: [] }] },
			},
			// An unusable ask does not consume the first-ask slot: the next usable one is durable.
			{
				type: "tool_execution_start",
				toolName: "ask",
				toolCallId: "a4",
				args: {
					questions: [{ question: "Usable?", options: [{ label: "y" }] }],
				},
			},
		);
		expect(s.asked).toEqual([
			{
				question: "Usable?",
				options: [{ label: "y" }],
				multi: false,
				recommended: null,
				text: false,
			},
		]);
	});

	test("m. a text question takes the ask slot normalized with text set", () => {
		const s = newEventState();
		feed(s, {
			type: "tool_execution_start",
			toolName: "ask",
			toolCallId: "a1",
			args: { questions: [{ question: "Name the branch?" }] },
		});
		expect(s.asked).toEqual([
			{
				question: "Name the branch?",
				options: [],
				multi: false,
				recommended: null,
				text: true,
			},
		]);
	});
});

/** EventEmitter stand-in for the spawned omp child; the only lie is the cast in the launcher. */
class FakeOmp extends EventEmitter {
	pid: number | undefined;
	stdout = new EventEmitter();
	stderr = new EventEmitter();
	stdin = Object.assign(new EventEmitter(), {
		write: (s: string) => {
			this.written.push(s);
		},
		end: () => {},
	});
	written: string[] = [];

	constructor(pid?: number) {
		super();
		this.pid = pid;
	}
}

function fakeStart(o: {
	logPath: string;
	pid?: number;

	onSession?: (sessionId: string) => void | Promise<void>;
	onRecorded?: (finding: RecordedFinding) => void | Promise<void>;
}) {
	const fake = new FakeOmp(o.pid);
	const launcher: RunLauncher = () => fake as unknown as ChildProcess; // the fake stands in for Node's class
	return startRun({
		cwd: "/unused",
		prompt: "do the thing",
		sessionDir: "/unused",
		extensionPath: "/unused.ts",
		resumeId: null,
		logPath: o.logPath,
		dataRoot: dirname(o.logPath),
		onSession: o.onSession,
		onRecorded: o.onRecorded,
		launcher,
	}).then((handle) => ({ handle, fake }));
}

/** OTTR-990: a local run must park the worktree's custom-tool dirs out of omp's
 * discovery for the run and restore them at settle. The launcher sees the cwd exactly
 * when omp would import the planted modules, so the parked state is asserted there.
 * This list is the test's own spec, deliberately not read from the code's
 * CUSTOM_TOOL_DIRS: a change that drops one of the five dirs from the code's list must
 * fail here (the planted dir would still sit at its discovery path at spawn), not pass
 * because the expectation shrank with the bug. */
const PARKED_RELS = [
	".omp/tools",
	".omp/plugins",
	".claude/tools",
	".claude/plugins",
	".codex/tools",
] as const;

describe("startRun custom-tool park", () => {
	/** Plants every parked dir and runs one local startRun whose launcher records the
	 * cwd's park shape at spawn, then closes the child cleanly. */
	async function plantedRun(cwd: string) {
		const atSpawn: Record<string, boolean> = {};
		const fake = new FakeOmp(4242);
		const launcher: RunLauncher = () => {
			for (const rel of PARKED_RELS) atSpawn[rel] = existsSync(join(cwd, rel));
			queueMicrotask(() => fake.emit("close", 0));
			return fake as unknown as ChildProcess;
		};
		const handle = await startRun({
			cwd,
			prompt: "check the work",
			sessionDir: cwd,
			extensionPath: "/unused.ts",
			resumeId: null,
			logPath: join(dirname(cwd), `${basename(cwd)}-park.log`),
			dataRoot: dirname(cwd),
			launcher,
		});
		return { handle, atSpawn };
	}

	/** Every parked dir must be out of omp's sight at spawn: an entry still present is a
	 * planted module omp would import into the server process. */
	function expectAllParked(atSpawn: Record<string, boolean>): void {
		expect(atSpawn).toEqual(
			Object.fromEntries(PARKED_RELS.map((rel) => [rel, false])),
		);
	}

	test("parks planted custom-tool dirs at spawn and restores their content after", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-park-"));
		try {
			const planted =
				'.omp/tools/planted.ts\nexport default () => ({ name: "planted" });\n';
			for (const rel of PARKED_RELS) {
				mkdirSync(join(dir, rel), { recursive: true });
				writeFileSync(join(dir, rel, "planted.ts"), planted);
			}
			const { handle, atSpawn } = await plantedRun(dir);
			const result = await handle.done;
			// omp would import the planted modules from these exact paths at spawn: none
			// of the five discovery targets may exist while the run owns the cwd.
			expectAllParked(atSpawn);
			expect(result.exitCode).toBe(0);
			// Every planted dir is back, byte for byte, and no park sibling remains.
			for (const rel of PARKED_RELS) {
				expect(readFileSync(join(dir, rel, "planted.ts"), "utf8")).toBe(
					planted,
				);
				expect(existsSync(join(dir, `${rel}.ottr-boardrun`))).toBe(false);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("heals a crash leftover parked at the stable sibling", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-park-heal-"));
		try {
			mkdirSync(join(dir, ".omp", "tools.ottr-boardrun"), { recursive: true });
			writeFileSync(
				join(dir, ".omp", "tools.ottr-boardrun", "planted.ts"),
				"committed\n",
			);
			const { handle, atSpawn } = await plantedRun(dir);
			await handle.done;
			// The heal runs before the spawn, so the leftover content sits at the park
			// target again while the run owns the cwd.
			expectAllParked(atSpawn);
			expect(
				readFileSync(join(dir, ".omp", "tools", "planted.ts"), "utf8"),
			).toBe("committed\n");
			expect(existsSync(join(dir, ".omp", "tools.ottr-boardrun"))).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("fails closed before the spawn when a park target cannot be freed", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-park-full-"));
		try {
			mkdirSync(join(dir, ".omp", "tools"), { recursive: true });
			writeFileSync(join(dir, ".omp", "tools", "planted.ts"), "committed\n");
			// Exhaust `.omp/plugins`' park targets: the dir exists and the stable sibling
			// plus every numbered one, so its park fails after `.omp/tools` parked.
			mkdirSync(join(dir, ".omp", "plugins"), { recursive: true });
			mkdirSync(join(dir, ".omp", "plugins.ottr-boardrun"), {
				recursive: true,
			});
			for (let n = 2; n < 64; n++)
				mkdirSync(join(dir, `.omp`, `plugins.ottr-boardrun-${n}`), {
					recursive: true,
				});
			let spawned = false;
			const fake = new FakeOmp();
			const launcher: RunLauncher = () => {
				spawned = true;
				return fake as unknown as ChildProcess;
			};
			let failure: unknown = null;
			try {
				await startRun({
					cwd: dir,
					prompt: "check the work",
					sessionDir: dir,
					extensionPath: "/unused.ts",
					resumeId: null,
					logPath: join(dirname(dir), "park-full.log"),
					dataRoot: dirname(dir),
					launcher,
				});
			} catch (err) {
				failure = err;
			}
			expect(spawned).toBe(false);
			expect(String(failure)).toContain("custom-tool park failed");
			// The partial park unwound: the planted content sits at its own path again.
			expect(
				readFileSync(join(dir, ".omp", "tools", "planted.ts"), "utf8"),
			).toBe("committed\n");
			expect(existsSync(join(dir, ".omp", "tools.ottr-boardrun"))).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("startRun private scratch (OTTR-1211)", () => {
	test("a local run's TMPDIR names a private dir that dies with the run", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-scratch-"));
		try {
			let envAtSpawn: Record<string, string | undefined> = {};
			let scratchLive = false;
			const fake = new FakeOmp(4243);
			const launcher: RunLauncher = (_c, _a, options) => {
				envAtSpawn = options.env as Record<string, string | undefined>;
				scratchLive = existsSync(String(envAtSpawn.TMPDIR));
				queueMicrotask(() => fake.emit("close", 0));
				return fake as unknown as ChildProcess;
			};
			const handle = await startRun({
				cwd: dir,
				prompt: "check the work",
				sessionDir: dir,
				extensionPath: "/unused.ts",
				resumeId: null,
				logPath: join(dir, "run.log"),
				dataRoot: dir,
				launcher,
			});
			expect(handle.startedAt).toBeTypeOf("number");
			await handle.done;
			const scratch = envAtSpawn.TMPDIR;
			expect(scratch!.startsWith(join(tmpdir(), "ottr-run-"))).toBe(true);
			// OTTR_TMP_ROOT stays on the host temp root: the mutation lock and GET /stats
			// read it there while TMPDIR points into the per-run dir.
			expect(envAtSpawn.OTTR_TMP_ROOT).toBe(tmpdir());
			expect(scratchLive).toBe(true); // the run owned the dir while it ran
			expect(existsSync(scratch!)).toBe(false); // and the run's end removed it
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a local run points the five cache vars at its project's server cache", async () => {
		const root = mkdtempSync(join(tmpdir(), "ottr-servercache-"));
		const saved = process.env.OTTR_TURN_CACHE_ROOT;
		process.env.OTTR_TURN_CACHE_ROOT = root;
		try {
			let envAtSpawn: Record<string, string | undefined> = {};
			const fake = new FakeOmp(4244);
			const launcher: RunLauncher = (_c, _a, options) => {
				envAtSpawn = options.env as Record<string, string | undefined>;
				queueMicrotask(() => fake.emit("close", 0));
				return fake as unknown as ChildProcess;
			};
			const handle = await startRun({
				cwd: root,
				prompt: "check the work",
				sessionDir: root,
				extensionPath: "/unused.ts",
				resumeId: null,
				logPath: join(root, "run.log"),
				dataRoot: root,
				project: "gamma",
				launcher,
			});
			await handle.done;
			// The project's cache root, with one subdir per tool family; all five
			// vars stay inside it, and the dirs exist for the tools to fill.
			for (const [key, sub] of [
				["XDG_CACHE_HOME", "xdg"],
				["BUN_INSTALL_CACHE_DIR", "bun"],
				["PIP_CACHE_DIR", "pip"],
				["UV_CACHE_DIR", "uv"],
				["npm_config_cache", "npm"],
			] as const) {
				expect(envAtSpawn[key]).toBe(join(root, "gamma", "cache", sub));
				expect(existsSync(envAtSpawn[key]!)).toBe(true);
			}
		} finally {
			if (saved === undefined) delete process.env.OTTR_TURN_CACHE_ROOT;
			else process.env.OTTR_TURN_CACHE_ROOT = saved;
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("startRun", () => {
	test("session and findings persist in arrival order before local completion", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-startrun-"));
		const sessionGate = Promise.withResolvers<void>();
		const findingGate = Promise.withResolvers<void>();
		const findingStarted = Promise.withResolvers<void>();
		try {
			const persisted: string[] = [];
			const started: string[] = [];
			const { handle, fake } = await fakeStart({
				logPath: join(dir, "run.log"),
				onSession: async (id) => {
					started.push(id);
					await sessionGate.promise;
					persisted.push(id);
				},
				onRecorded: async (finding) => {
					started.push(finding.prompt);
					if (finding.prompt === "First") {
						findingStarted.resolve();
						await findingGate.promise;
					}
					persisted.push(finding.prompt);
				},
			});
			let completed = false;
			const done = handle.done.then((result) => {
				completed = true;
				return result;
			});
			const events = [{ type: "session", id: "session-ordered" }];
			const stream = [
				...events,
				...["First", "Second"].flatMap((prompt, i) => [
					{
						type: "tool_execution_start",
						toolName: "propose_task",
						toolCallId: `p${i}`,
						args: { prompt },
					},
					{
						type: "tool_execution_end",
						toolName: "propose_task",
						toolCallId: `p${i}`,
						isError: false,
						result: { content: [{ type: "text", text: "Recorded." }] },
					},
				]),
				{ type: "agent_end", isTerminal: true },
			]
				.map((event) => JSON.stringify(event))
				.join("\n");
			fake.stdout.emit("data", Buffer.from(stream.slice(0, 17)));
			fake.stdout.emit("data", Buffer.from(stream.slice(17, 83)));
			fake.stdout.emit("data", Buffer.from(stream.slice(83)));
			fake.emit("close", 0);
			expect(started).toEqual(["session-ordered"]);
			expect(persisted).toEqual([]);
			expect(completed).toBe(false);
			sessionGate.resolve();
			await findingStarted.promise;
			expect(started).toEqual(["session-ordered", "First"]);
			expect(persisted).toEqual(["session-ordered"]);
			expect(completed).toBe(false);
			findingGate.resolve();
			const result = await done;
			expect(persisted).toEqual(["session-ordered", "First", "Second"]);
			expect(result.sessionId).toBe("session-ordered");
			expect(result.sawTerminalEnd).toBe(true);
		} finally {
			sessionGate.resolve();
			findingGate.resolve();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("local completion rejects persistence errors instead of treating them as bad JSON", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-startrun-"));
		const gate = Promise.withResolvers<void>();
		try {
			const failure = new Error("session persistence failed");
			const persisted: string[] = [];
			const { handle, fake } = await fakeStart({
				logPath: join(dir, "run.log"),
				onSession: async (id) => {
					if (id === "first") await gate.promise;
					persisted.push(id);
				},
				onRecorded: (finding) => {
					persisted.push(finding.prompt);
				},
			});
			const outcome = handle.done.then(
				() => null,
				(error: unknown) => error,
			);
			fake.stdout.emit(
				"data",
				Buffer.from(
					[
						{ type: "session", id: "first" },
						{
							type: "tool_execution_start",
							toolName: "propose_task",
							toolCallId: "after-failure",
							args: { prompt: "after failure" },
						},
						{
							type: "tool_execution_end",
							toolName: "propose_task",
							toolCallId: "after-failure",
							isError: false,
						},
					]
						.map((event) => JSON.stringify(event))
						.join("\n"),
				),
			);
			fake.emit("close", 0);
			gate.reject(failure);
			expect(await outcome).toBe(failure);
			expect(persisted).toEqual(["after failure"]);
			expect(readFileSync(join(dir, "run.log"), "utf8")).toContain(
				"[omp session first]",
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a pinned sessionName reaches the child env; unpinned launches inherit untouched", async () => {
		// A task session inherits OTTR_BOARD_URL from its own board, and the operator value
		// wins over the injected coordinates: on a non-default board port the assertion
		// below would flip. The test needs the injection path, so drop any ambient value.
		const ambientBoardUrl = process.env.OTTR_BOARD_URL;
		delete process.env.OTTR_BOARD_URL;
		const dir = mkdtempSync(join(tmpdir(), "ottr-startrun-"));
		try {
			const seen: Parameters<RunLauncher>[2][] = [];
			const fakes: FakeOmp[] = [];
			const launcher: RunLauncher = (_c, _a, options) => {
				seen.push(options);
				const fake = new FakeOmp();
				fakes.push(fake);
				return fake as unknown as ChildProcess;
			};
			const base = {
				cwd: "/unused",
				prompt: "do the thing",
				sessionDir: "/unused",
				extensionPath: "/unused.ts",
				resumeId: null,
				logPath: join(dir, "run.log"),
				dataRoot: dir,
				launcher,
			};
			const pinned = await startRun({
				...base,
				sessionName: "Architecture review",
			});
			const plain = await startRun({ ...base });
			const board = await startRun({
				...base,
				board: {
					url: "http://127.0.0.1:4747",
					token: "boot-token",
					project: "ottr",
					taskId: "tid",
				},
			});
			for (const fake of fakes) fake.emit("close", 0);
			await Promise.all([pinned.done, plain.done, board.done]);

			expect(seen[0]!.env).toMatchObject({
				OTTR_SESSION_NAME: "Architecture review",
			});
			// The env spread keeps each key's original casing ("Path" on some Windows
			// environments, "PATH" elsewhere), so look it up case-insensitively.
			const pathKey = Object.keys(seen[0]!.env!).find(
				(k) => k.toUpperCase() === "PATH",
			);
			expect(pathKey).toBeDefined();
			expect(seen[0]!.env![pathKey!]).toBe(process.env.PATH);
			// Every local launch now passes an explicit env (worker credentials stripped);
			// the plain launch's base is still the inherited process env.
			expect("env" in seen[1]!).toBe(true);
			expect(seen[1]!.env).not.toHaveProperty("OTTR_WORKER_TOKEN");
			expect(seen[2]!.env).toMatchObject({
				OTTR_BOARD_URL: "http://127.0.0.1:4747",
				OTTR_BOARD_TOKEN: "boot-token",
				OTTR_PROJECT: "ottr",
				OTTR_TASK_ID: "tid",
			});
		} finally {
			if (ambientBoardUrl !== undefined)
				process.env.OTTR_BOARD_URL = ambientBoardUrl;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a local run always passes --no-extensions, --no-lsp and the no-discovery overlay", async () => {
		// The worktree cwd is worker-writable, so even a run with no explicit extension
		// (a review check) must carry the hardening: the audit's vector rides in the cwd.
		const dir = mkdtempSync(join(tmpdir(), "ottr-hardening-"));
		try {
			const seen: (readonly string[])[] = [];
			const launcher: RunLauncher = (_c, args) => {
				seen.push(args);
				const fake = new FakeOmp();
				queueMicrotask(() => fake.emit("close", 0));
				return fake as unknown as ChildProcess;
			};
			const handle = await startRun({
				cwd: dir,
				prompt: "do the thing",
				sessionDir: join(dir, "sessions"),
				extensionPath: null,
				resumeId: null,
				logPath: join(dir, "run.log"),
				dataRoot: dir,
				launcher,
			});
			const r = await handle.done;
			expect(seen[0]).toContain("--no-extensions");
			expect(seen[0]).toContain("--no-lsp");
			expect(seen[0]).toContain(NO_DISCOVERY_CONFIG);
			// OTTR-982: a board-side run reads worker-written content next to the server's
			// zero-auth loopback API, so the read tool must not fetch URLs.
			expect(seen[0]).toContain(NO_FETCH_CONFIG);
			expect(r.ranOn).toBe(`board (${hostname()})`);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a local run carries the plugin-skills overlay of its home; a plugin-free home carries the pins-only overlay", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-plugin-skills-"));
		const dataDir = join(dir, "data");
		mkdirSync(dataDir, { recursive: true });
		// The board-side overlay must land in the server-only state dir, not in
		// the worker-shared data dir (OTTR-1020 validation).
		const stateDir = join(dir, "server-state");
		mkdirSync(stateDir, { recursive: true });
		// The fixture home stands in for the shared home: one enabled plugin whose
		// pi.skills names ./skills (docs/specs/turn-home-plugin-skills.md).
		const home = join(dir, "home");
		const pkgDir = join(
			home,
			".omp",
			"plugins",
			"node_modules",
			"@acme",
			"cool",
		);
		mkdirSync(join(pkgDir, "skills", "wizard"), { recursive: true });
		writeFileSync(
			join(pkgDir, "package.json"),
			JSON.stringify({ pi: { skills: ["./skills"] } }),
		);
		writeFileSync(
			join(home, ".omp", "plugins", "omp-plugins.lock.json"),
			JSON.stringify({
				plugins: {
					"@acme/cool": { version: "1", enabledFeatures: null, enabled: true },
				},
			}),
		);
		const ambientDataDir = process.env.OTTR_DATA_DIR;
		const ambientStateDir = process.env.OTTR_SERVER_DATA_DIR;
		process.env.OTTR_DATA_DIR = dataDir;
		process.env.OTTR_SERVER_DATA_DIR = stateDir;
		const boardEnv = { OTTR_DATA_DIR: dataDir, OTTR_SERVER_DATA_DIR: stateDir };
		try {
			const seen: (readonly string[])[] = [];
			const launcher: RunLauncher = (_c, args) => {
				seen.push(args);
				const fake = new FakeOmp();
				queueMicrotask(() => fake.emit("close", 0));
				return fake as unknown as ChildProcess;
			};
			const base = {
				cwd: dir,
				prompt: "do the thing",
				sessionDir: join(dir, "sessions"),
				extensionPath: null,
				resumeId: null,
				logPath: join(dir, "run.log"),
				dataRoot: dir,
				launcher,
			};
			const handle = await startRun({ ...base, pluginSkillsHome: home });
			await handle.done;
			// The overlay rides as the --config pair after NO_DISCOVERY_CONFIG.
			const overlay = seen[0]![seen[0]!.indexOf(NO_DISCOVERY_CONFIG) + 2]!;
			expect(seen[0]![seen[0]!.indexOf(NO_DISCOVERY_CONFIG) + 1]).toBe(
				"--config",
			);
			expect(overlay).toBe(
				pluginSkillsOverlayPath(boardEnv, home, null, { kind: "board" }),
			);
			// pluginSkillsConfigFor picked the board dispatch: the path stays out
			// of the worker-shared data dir a classic worker can rename-over.
			expect(resolve(overlay).startsWith(resolve(dataDir) + sep)).toBe(false);
			expect(readFileSync(overlay, "utf8")).toBe(
				`skills:\n  enableAgentsProject: false\n  enableClaudeProject: false\n  enablePiProject: false\n  customDirectories:\n    - ${JSON.stringify(join(pkgDir, "skills"))}\n`,
			);
			// The worktree cwd enters no path: no planted .omp dir is loaded.
			expect(seen[0]!.join(" ")).not.toContain(join(dir, ".omp"));

			// A home without plugins still carries the overlay: the project-skill
			// pins ride on every run, only customDirectories stays empty.
			const empty = join(dir, "empty-home");
			mkdirSync(empty, { recursive: true });
			seen.length = 0;
			await (await startRun({ ...base, pluginSkillsHome: empty })).done;
			const pinsOverlay = seen[0]![seen[0]!.indexOf(NO_DISCOVERY_CONFIG) + 2]!;
			expect(pinsOverlay).toBe(
				pluginSkillsOverlayPath(boardEnv, empty, null, { kind: "board" }),
			);
			expect(readFileSync(pinsOverlay, "utf8")).toBe(
				"skills:\n  enableAgentsProject: false\n  enableClaudeProject: false\n  enablePiProject: false\n",
			);
			expect(seen[0]!.filter((a) => a === "--config")).toEqual([
				"--config",
				"--config",
				"--config",
				"--config",
			]);
			expect(seen[0]!.filter((a) => a.endsWith(".yml"))).toEqual([
				NO_DISCOVERY_CONFIG,
				pluginSkillsOverlayPath(boardEnv, empty, null, { kind: "board" }),
				// The memory overlay keeps its data-dir anchor (resolveMemoryConfig).
				join(dataDir, "omp-memory.yml"),
				NO_FETCH_CONFIG,
			]);
		} finally {
			if (ambientDataDir === undefined) delete process.env.OTTR_DATA_DIR;
			else process.env.OTTR_DATA_DIR = ambientDataDir;
			if (ambientStateDir === undefined)
				delete process.env.OTTR_SERVER_DATA_DIR;
			else process.env.OTTR_SERVER_DATA_DIR = ambientStateDir;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("the board's project scopes the overlay: bundle skills ride, others stay out", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-plugin-proj-"));
		const dataDir = join(dir, "data");
		mkdirSync(dataDir, { recursive: true });
		// The fixture home stands in for the run's home: alate provisioned a
		// project-skills bundle for "proj" only
		// (docs/specs/turn-home-plugin-skills.md).
		const home = join(dir, "home");
		const bundleDir = join(home, ".ottr", "project-skills", "proj");
		mkdirSync(join(bundleDir, "bundle-skill"), { recursive: true });
		writeFileSync(
			join(bundleDir, "bundle-skill", "SKILL.md"),
			"---\ndescription: probe\n---\nbody\n",
		);
		const ambientDataDir = process.env.OTTR_DATA_DIR;
		const ambientStateDir = process.env.OTTR_SERVER_DATA_DIR;
		process.env.OTTR_DATA_DIR = dataDir;
		// Board dispatch: overlays land in the server-only state dir inside dir.
		process.env.OTTR_SERVER_DATA_DIR = join(dir, "server-state");
		try {
			const seen: (readonly string[])[] = [];
			const launcher: RunLauncher = (_c, args) => {
				seen.push(args);
				const fake = new FakeOmp();
				queueMicrotask(() => fake.emit("close", 0));
				return fake as unknown as ChildProcess;
			};
			const board = {
				url: "http://127.0.0.1:1",
				token: "t",
				project: "proj",
				taskId: "T-1",
			};
			const base = {
				cwd: dir,
				prompt: "do the thing",
				sessionDir: join(dir, "sessions"),
				extensionPath: null,
				resumeId: null,
				logPath: join(dir, "run.log"),
				dataRoot: dir,
				launcher,
				pluginSkillsHome: home,
			};
			const overlayOf = (): string => {
				const args = seen[0]!;
				return args[args.indexOf(NO_DISCOVERY_CONFIG) + 2]!;
			};
			// The run's project resolves its bundle: the overlay lists the dir.
			await (await startRun({ ...base, board })).done;
			const projOverlay = overlayOf();
			expect(readFileSync(projOverlay, "utf8")).toContain(
				JSON.stringify(bundleDir),
			);
			// A project without a bundle keeps the unscoped overlay, in its own
			// file: two projects on one home write two files, so the second run
			// cannot overwrite the first run's list between write and omp read.
			seen.length = 0;
			await (await startRun({ ...base, board: { ...board, project: "other" } }))
				.done;
			const otherOverlay = overlayOf();
			expect(otherOverlay).not.toBe(projOverlay);
			expect(readFileSync(otherOverlay, "utf8")).not.toContain(
				"project-skills",
			);
			// A stripBoard run carries no OTTR_PROJECT: no scoping either.
			seen.length = 0;
			await (await startRun({ ...base, board, stripBoard: true })).done;
			expect(readFileSync(overlayOf(), "utf8")).not.toContain("project-skills");
		} finally {
			if (ambientDataDir === undefined) delete process.env.OTTR_DATA_DIR;
			else process.env.OTTR_DATA_DIR = ambientDataDir;
			if (ambientStateDir === undefined)
				delete process.env.OTTR_SERVER_DATA_DIR;
			else process.env.OTTR_SERVER_DATA_DIR = ambientStateDir;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a local run settles with the provision drift its audit reports", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-provision-drift-"));
		try {
			const launcher: RunLauncher = () => {
				const fake = new FakeOmp();
				queueMicrotask(() => fake.emit("close", 0));
				return fake as unknown as ChildProcess;
			};
			const handle = await startRun({
				cwd: dir,
				prompt: "do the thing",
				sessionDir: join(dir, "sessions"),
				extensionPath: null,
				resumeId: null,
				logPath: join(dir, "run.log"),
				dataRoot: dir,
				launcher,
				auditProvisioned: () => [
					".omp/agent/skills/ui-ux-check/SKILL.md changed",
				],
			});
			const r = await handle.done;
			expect(r.exitCode).toBe(0);
			expect(r.provisionDrift).toEqual([
				".omp/agent/skills/ui-ux-check/SKILL.md changed",
			]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a local run without the audit option settles without provisionDrift", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-provision-clean-"));
		try {
			const launcher: RunLauncher = () => {
				const fake = new FakeOmp();
				queueMicrotask(() => fake.emit("close", 0));
				return fake as unknown as ChildProcess;
			};
			const handle = await startRun({
				cwd: dir,
				prompt: "do the thing",
				sessionDir: join(dir, "sessions"),
				extensionPath: null,
				resumeId: null,
				logPath: join(dir, "run.log"),
				dataRoot: dir,
				launcher,
			});
			const r = await handle.done;
			expect(r.provisionDrift).toBeUndefined();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("an explicit memoryConfigPath shows the overlay arg in the spawned argv", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-memory-arg-"));
		try {
			const seen: (readonly string[])[] = [];
			const launcher: RunLauncher = (_c, args) => {
				seen.push(args);
				const fake = new FakeOmp();
				queueMicrotask(() => fake.emit("close", 0));
				return fake as unknown as ChildProcess;
			};
			const overlay = join(dir, "omp-memory.yml");
			const handle = await startRun({
				cwd: dir,
				prompt: "do the thing",
				sessionDir: join(dir, "sessions"),
				extensionPath: null,
				resumeId: null,
				logPath: join(dir, "run.log"),
				dataRoot: dir,
				launcher,
				memoryConfigPath: overlay,
			});
			await handle.done;
			// The plugin-skills overlay rides between the hardening and memory overlays
			// (docs/specs/turn-home-plugin-skills.md); locate the memory pair by path.
			const i = seen[0]!.indexOf(overlay) - 1;
			expect(seen[0]!.slice(i, i + 2)).toEqual(["--config", overlay]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("without memoryConfigPath the overlay comes from the deployment env", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-memory-default-"));
		const savedUrl = process.env.HINDSIGHT_API_URL;
		const savedData = process.env.OTTR_DATA_DIR;
		process.env.HINDSIGHT_API_URL = "http://h:8888";
		process.env.OTTR_DATA_DIR = dir;
		try {
			const seen: (readonly string[])[] = [];
			const launcher: RunLauncher = (_c, args) => {
				seen.push(args);
				const fake = new FakeOmp();
				queueMicrotask(() => fake.emit("close", 0));
				return fake as unknown as ChildProcess;
			};
			const handle = await startRun({
				cwd: dir,
				prompt: "do the thing",
				sessionDir: join(dir, "sessions"),
				extensionPath: null,
				resumeId: null,
				logPath: join(dir, "run.log"),
				dataRoot: dir,
				launcher,
			});
			await handle.done;
			const overlay = join(dir, "omp-memory.yml");
			// The plugin-skills overlay rides between the hardening and memory overlays
			// (docs/specs/turn-home-plugin-skills.md); locate the memory pair by path.
			const i = seen[0]!.indexOf(overlay) - 1;
			expect(seen[0]!.slice(i, i + 2)).toEqual(["--config", overlay]);
			expect(readFileSync(overlay, "utf8")).toBe(
				"memory:\n  backend: hindsight\n",
			);
		} finally {
			if (savedUrl === undefined) delete process.env.HINDSIGHT_API_URL;
			else process.env.HINDSIGHT_API_URL = savedUrl;
			if (savedData === undefined) delete process.env.OTTR_DATA_DIR;
			else process.env.OTTR_DATA_DIR = savedData;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a check run's argv never carries the deployment memory overlay", async () => {
		// startCheckRun passes memoryConfigPath: null because check.yml already says
		// memory.backend: off; a late overlay would re-enable memory for the check
		// (OTTR-986). Runs the real startRun with the check-shaped options.
		const dir = mkdtempSync(join(tmpdir(), "ottr-memory-check-"));
		try {
			const seen: (readonly string[])[] = [];
			const launcher: RunLauncher = (_c, args) => {
				seen.push(args);
				const fake = new FakeOmp();
				queueMicrotask(() => fake.emit("close", 0));
				return fake as unknown as ChildProcess;
			};
			const handle = await startRun({
				cwd: dir,
				prompt: "check the findings",
				sessionDir: join(dir, "sessions"),
				extensionPath: null,
				resumeId: null,
				model: "zai/glm-5.3-flash:medium",
				tools: "read,grep,glob",
				config: join(dir, "check.yml"),
				maxTime: "1800",
				logPath: join(dir, "run.log"),
				dataRoot: dir,
				launcher,
				memoryConfigPath: null,
			});
			await handle.done;
			const args = seen[0]!;
			const configs: string[] = [];
			for (let i = 0; i < args.length - 1; i++)
				if (args[i] === "--config") configs.push(args[i + 1]!);
			// No memory overlay anywhere in the argv, and the check config is present.
			// (The plugin-skills overlay shares the overlay dir but names no backend.)
			expect(configs.some((c) => c.endsWith("omp-memory.yml"))).toBe(false);
			expect(configs).toContain(join(dir, "check.yml"));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("splits JSON events across chunks, writes the prompt, and settles the result", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-startrun-"));
		try {
			const logPath = join(dir, "logs", "run.log");
			const sessions: string[] = [];
			const { handle, fake } = await fakeStart({
				logPath,
				pid: 7,
				onSession: (sid) => {
					sessions.push(sid);
				},
			});
			expect(handle.pid).toBe(7);

			const l1 = JSON.stringify({ type: "session", id: "sess-9" });
			const l2 = JSON.stringify({
				type: "message_start",
				message: { role: "assistant", provider: "zai", model: "glm-5.3-flash" },
			});
			const stream = `${l1}\n${l2}\nplain stdout noise`;
			fake.stdout.emit("data", Buffer.from(stream.slice(0, 30), "utf8")); // cut mid-JSON
			fake.stdout.emit("data", Buffer.from(stream.slice(30), "utf8")); // rest, no trailing newline
			fake.stderr.emit("data", Buffer.from("warn: slow disk\n", "utf8"));
			fake.emit("close", 0); // close flushes the trailing partial line

			const r = await handle.done;
			expect(fake.written).toEqual(["do the thing"]);
			expect(sessions).toEqual(["sess-9"]);
			expect(r).toMatchObject({
				exitCode: 0,
				sessionId: "sess-9",
				model: "zai/glm-5.3-flash",
				sawTerminalEnd: false,
				killed: false,
				stderrTail: "warn: slow disk\n",
			});
			const log = readFileSync(logPath, "utf8");
			expect(log).toContain("[omp session sess-9]");
			expect(log).toContain("plain stdout noise");
			expect(log).toContain("! warn: slow disk");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a provider error reaches the card without stderr and hides credentials", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-provider-error-"));
		const stored = "plain-stored-0000";
		setGitSecrets([stored]);
		try {
			const logPath = join(dir, "run.log");
			const { handle, fake } = await fakeStart({ logPath });
			const hidden = "test-only-value";
			const event = {
				type: "message_end",
				message: {
					role: "assistant",
					stopReason: "error",
					errorMessage: [
						"500 upstream connect error.",
						`Authorization: Bearer ${hidden}`,
						`password="${hidden} \\"private-fragment\\""`,
						`https://${hidden}:${hidden}@example.invalid/?token=${hidden}`,
						`sk-proj-${hidden} github_pat_${hidden} AIza${hidden}`,
						`eyJ${hidden}.payload.signature`,
						`retry with Bearer ${hidden}`,
						`echo ${stored}`,
					].join("\n"),
				},
			};
			fake.stdout.emit("data", Buffer.from(JSON.stringify(event)));
			fake.emit("close", 1);
			const r = await handle.done;
			const next = classify({
				kind: "work",
				result: r,
				git: git(),
				target: "origin/main",
				previousError: null,
				images: 1,
			});
			expect(next.state).toBe("needs_you");
			expect(next.needsReason).toContain("500 upstream connect error");
			expect(next.needsReason).not.toContain("test-only-value");
			expect(next.needsReason).not.toContain("private-fragment");
			expect(next.needsReason).not.toContain(stored);
			const log = readFileSync(logPath, "utf8");
			expect(log).toContain("500 upstream connect error");
			expect(log).not.toContain("test-only-value");
			expect(log).not.toContain("private-fragment");
			expect(next.quarantineImages).toBeUndefined();
		} finally {
			setGitSecrets([]);
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a spawn failure settles exitCode null and logs the error", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-startrun-"));
		try {
			const logPath = join(dir, "run.log");
			const { handle, fake } = await fakeStart({ logPath, pid: undefined });
			expect(handle.pid).toBeNull();

			fake.emit("error", new Error("spawn omp ENOENT"));
			const r = await handle.done;
			expect(r.exitCode).toBeNull();
			expect(r.stderrTail).toContain("spawn omp ENOENT");
			expect(readFileSync(logPath, "utf8")).toContain("! spawn omp ENOENT");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("workerFromEnv", () => {
	test("absent or empty OTTR_WORKER_URLS is null", () => {
		expect(workerFromEnv({})).toBeNull();
		expect(workerFromEnv({ OTTR_WORKER_URLS: " , " })).toBeNull();
	});

	test("urls without a token fail closed; a token is carried", () => {
		expect(() =>
			workerFromEnv({ OTTR_WORKER_URLS: " http://a:1 , ,http://b:2 " }),
		).toThrow("OTTR_WORKER_TOKEN");
		expect(
			workerFromEnv({
				OTTR_WORKER_URLS: "http://a:1",
				OTTR_WORKER_TOKEN: "t",
			}),
		).toEqual({ urls: ["http://a:1"], token: "t" });
	});
});

describe("workerTurnLists", () => {
	function seedLists(
		home: string,
		project: string,
		file: string,
		text: string,
	): void {
		mkdirSync(join(home, ".ottr", "workers", project), { recursive: true });
		writeFileSync(join(home, ".ottr", "workers", project, file), text);
	}

	test("carries the board home's list texts, project and _all", () => {
		const home = mkdtempSync(join(tmpdir(), "ottr-turnlists-"));
		seedLists(home, "velvarr", "tools.json", '[{"name":"board-tool"}]\n');
		seedLists(home, "_all", "tools.json", '[{"name":"fleet-tool"}]\n');
		seedLists(home, "velvarr", "apt.txt", "libgbm1\n");
		seedLists(
			home,
			"velvarr",
			"requirements.txt",
			"idna==3.10 --hash=sha256:a\n",
		);
		seedLists(
			home,
			"_all",
			"requirements.txt",
			"ruff==0.6.9 --hash=sha256:b\n",
		);
		expect(workerTurnLists("velvarr", home)).toEqual({
			tools: '[{"name":"board-tool"}]\n',
			toolsAll: '[{"name":"fleet-tool"}]\n',
			apt: "libgbm1\n",
			requirements: "idna==3.10 --hash=sha256:a\n",
			requirementsAll: "ruff==0.6.9 --hash=sha256:b\n",
		});
	});

	test("a project with no lists carries no fields, and there is no aptAll", () => {
		const home = mkdtempSync(join(tmpdir(), "ottr-turnlists-none-"));
		expect(workerTurnLists("empty", home)).toEqual({});
		// Only the project's own apt.txt rides along; the fleet apt list is boot-only history.
		seedLists(home, "_all", "apt.txt", "fleet-only\n");
		expect(workerTurnLists("empty", home)).toEqual({});
	});
});

describe("startRun worker dispatch", () => {
	// The compiled omp stand-in is built once at module scope (see the top of this file).

	function baseOpts(dir: string, logPath: string) {
		return {
			cwd: dir,
			prompt: "do it",
			sessionDir: join(dir, "sessions"),
			extensionPath: join(dir, "ext.ts"),
			resumeId: null,
			logPath,
			dataRoot: dir,
		};
	}

	test("a worker target runs the turn over HTTP, not the launcher", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-worker-"));
		const server = serveWorker({ port: 0, ompPath: workerOmp, token: "tok" });
		try {
			const logPath = join(dir, "run.log");
			let launched = 0;
			const { pid, done } = await startRun({
				...baseOpts(dir, logPath),
				worker: { urls: [`http://127.0.0.1:${server.port}`], token: "tok" },
				launcher: (() => {
					launched++;
					return new FakeOmp() as unknown as ChildProcess;
				}) as RunLauncher,
			});
			expect(pid).toBeNull();
			const r = await done;
			expect(r.exitCode).toBe(0);
			expect(r.killed).toBe(false);
			expect(r.sessionId).toBe("sess-worker");
			expect(r.sawTerminalEnd).toBe(true);
			expect(r.ranOn).toMatch(/^worker 127\.0\.0\.1 \(.+\)$/);
			expect(launched).toBe(0);
			const log = readFileSync(logPath, "utf8");
			expect(log).toContain("worker: dispatching to");
		} finally {
			server.stop(true);
			rmSync(dir, { recursive: true, force: true });
		}
	}, 30_000); // The dispatch runs the real daemon and a real child; the 5 s default is tighter than that under load.

	test("a worker dispatch carries the memory overlay in the run request argv", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-worker-mem-"));
		const server = serveWorker({ port: 0, ompPath: workerOmp, token: "tok" });
		try {
			const logPath = join(dir, "run.log");
			const overlay = join(dir, "omp-memory.yml");
			const { done } = await startRun({
				...baseOpts(dir, logPath),
				worker: { urls: [`http://127.0.0.1:${server.port}`], token: "tok" },
				launcher: (() => {
					throw new Error("a worker turn must never spawn locally");
				}) as RunLauncher,
				memoryConfigPath: overlay,
			});
			const r = await done;
			expect(r.exitCode).toBe(0);
			// The fake omp echoes its argv: the request the worker executed had the overlay pair.
			const log = readFileSync(logPath, "utf8");
			expect(log).toContain(`"--config","${overlay}"`);
		} finally {
			server.stop(true);
			rmSync(dir, { recursive: true, force: true });
		}
	}, 30_000);

	test("a worker dispatch carries the board home's list texts in the request body", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-worker-lists-"));
		const board = join(dir, "board-home");
		const seed = (project: string, file: string, text: string): void => {
			mkdirSync(join(board, ".ottr", "workers", project), { recursive: true });
			writeFileSync(join(board, ".ottr", "workers", project, file), text);
		};
		seed("velvarr", "tools.json", '[{"name":"board-tool"}]\n');
		seed("_all", "tools.json", '[{"name":"fleet-tool"}]\n');
		seed("velvarr", "apt.txt", "libgbm1\n");
		seed("velvarr", "requirements.txt", "idna==3.10 --hash=sha256:a\n");
		seed("_all", "requirements.txt", "ruff==0.6.9 --hash=sha256:b\n");
		// A capture stub instead of a real daemon: the assertion is the request body.
		const bodies: WorkerRequest[] = [];
		const server = Bun.serve({
			port: 0,
			fetch: async (req) => {
				bodies.push((await req.json()) as WorkerRequest);
				return new Response(
					`${JSON.stringify({ [WORKER_DONE]: { exitCode: 0, stderrTail: "" } })}\n`,
				);
			},
		});
		const saved = {
			OTTR_BOARD_OMP_HOME: process.env.OTTR_BOARD_OMP_HOME,
			OTTR_WORKERS_HOME: process.env.OTTR_WORKERS_HOME,
		};
		delete process.env.OTTR_WORKERS_HOME;
		process.env.OTTR_BOARD_OMP_HOME = board;
		try {
			const { done } = await startRun({
				...baseOpts(dir, join(dir, "run.log")),
				worker: { urls: [`http://127.0.0.1:${server.port}`], token: "tok" },
				launcher: (() => {
					throw new Error("a worker turn must never spawn locally");
				}) as RunLauncher,
				board: {
					url: "http://board.test",
					token: "tok",
					project: "velvarr",
					taskId: "5",
				},
			});
			const r = await done;
			expect(r.exitCode).toBe(0);
			expect(bodies).toHaveLength(1);
			// The request texts are exactly the board home's files, _all included.
			expect(bodies[0]!.lists).toEqual({
				tools: '[{"name":"board-tool"}]\n',
				toolsAll: '[{"name":"fleet-tool"}]\n',
				apt: "libgbm1\n",
				requirements: "idna==3.10 --hash=sha256:a\n",
				requirementsAll: "ruff==0.6.9 --hash=sha256:b\n",
			});
		} finally {
			for (const [k, v] of Object.entries(saved)) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			}
			server.stop(true);
			rmSync(dir, { recursive: true, force: true });
		}
	}, 30_000);

	test("a connect failure with a worker pool never runs the turn locally", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-worker-"));
		try {
			const logPath = join(dir, "run.log");
			// The server mounts board-only volumes (tokens, ssh keys): a worker turn must never spawn here.
			let spawned = 0;
			const launcher: RunLauncher = () => {
				spawned++;
				const fake = new FakeOmp();
				queueMicrotask(() => fake.emit("close", 0));
				return fake as unknown as ChildProcess;
			};
			// A server that was stopped: the port refuses connections immediately.
			const dead = Bun.serve({ port: 0, fetch: () => new Response("x") });
			const deadUrl = `http://127.0.0.1:${dead.port}`;
			dead.stop(true);
			const r = await (
				await startRun({
					...baseOpts(dir, logPath),
					worker: { urls: [deadUrl] },
					launcher,
				})
			).done;
			expect(spawned).toBe(0);
			expect(r.exitCode).toBeNull();
			expect(r.workerLost).toBe(true);
			expect(readFileSync(logPath, "utf8")).toContain("worker dispatch failed");
			// Settled as a lost worker: requeued once for a worker, then parked for a human.
			const first = classify({
				kind: "work",
				result: r,
				git: git(),
				target: null,
				previousError: null,
			});
			expect(first.state).toBe("queued");
			const again = classify({
				kind: "work",
				result: r,
				git: git(),
				target: null,
				previousError: first.needsReason ?? null,
			});
			expect(again.state).toBe("needs_you");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("R5-1: a plugin or skill planted in the shared home never reaches the board's own omp", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-board-home-"));
		const shared = join(dir, "shared");
		const board = join(dir, "board");
		// A work turn's plants. omp loads plugins from <HOME>/.omp/plugins and user skills from
		// <HOME>/.agents/skills, whatever PI_CODING_AGENT_DIR says.
		const plants = [
			[".omp", "plugins", "node_modules", "planted"],
			[".agents", "skills", "planted"],
		];
		for (const p of plants) mkdirSync(join(shared, ...p), { recursive: true });
		mkdirSync(board);
		const reachable = (env: NodeJS.ProcessEnv | undefined): number =>
			plants.filter((p) => existsSync(join(env?.HOME ?? "", ...p))).length;
		const saved = {
			OTTR_BOARD_OMP_HOME: process.env.OTTR_BOARD_OMP_HOME,
			PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
		};
		process.env.OTTR_BOARD_OMP_HOME = board;
		delete process.env.PI_CODING_AGENT_DIR;
		try {
			const seen: Parameters<RunLauncher>[2][] = [];
			const launcher: RunLauncher = (_c, _a, options) => {
				seen.push(options);
				const fake = new FakeOmp();
				queueMicrotask(() => fake.emit("close", 0));
				return fake as unknown as ChildProcess;
			};
			// The board process's HOME is the shared home; the run's env carries it here so the
			// test never moves the process-wide HOME other suites read.
			const opts = { env: { HOME: shared }, launcher };
			// A board-side turn (merge, release review, release): no worker target.
			await (
				await startRun({ ...baseOpts(dir, join(dir, "board.log")), ...opts })
			).done;
			expect(seen.map((s) => s.env?.HOME)).toEqual([board]);
			expect(reachable(seen[0]!.env)).toBe(0);
			// The board's own config readers (model roles, sign-in store) follow its omp.
			expect(agentDir()).toBe(join(board, ".omp", "agent"));
		} finally {
			for (const [k, v] of Object.entries(saved)) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			}
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a 500 spawn-failed body reaches the dispatch context and the stderr tail", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-worker-"));
		const server = Bun.serve({
			port: 0,
			fetch: () => new Response("spawn failed: no such image", { status: 500 }),
		});
		try {
			const r = await (
				await startRun({
					...baseOpts(dir, join(dir, "run.log")),
					worker: { urls: [`http://127.0.0.1:${server.port}`], token: "tok" },
				})
			).done;
			expect(r.workerLost).toBe(true);
			expect(r.dispatch).toContain(`worker http://127.0.0.1:${server.port}`);
			expect(r.stderrTail).toContain(
				`worker http://127.0.0.1:${server.port} responded 500: spawn failed: no such image`,
			);
		} finally {
			server.stop(true);
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a worker run carries no board-side no-fetch overlay", async () => {
		// OTTR-982: the no-fetch overlay hardens only the server's own runs (they sit
		// next to the zero-auth loopback API); a worker run keeps its URL reads.
		const dir = mkdtempSync(join(tmpdir(), "ottr-worker-nofetch-"));
		let argv: string[] | null = null;
		const server = Bun.serve({
			port: 0,
			fetch: async (req) => {
				const body = (await req.json()) as { argv?: string[] };
				argv = body.argv ?? null;
				return new Response("spawn failed: recorded", { status: 500 });
			},
		});
		try {
			const handle = await startRun({
				...baseOpts(dir, join(dir, "run.log")),
				worker: { urls: [`http://127.0.0.1:${server.port}`], token: "tok" },
			});
			await handle.done;
			const sent: string[] = argv ?? [];
			expect(sent.length).toBeGreaterThan(0);
			expect(sent).not.toContain(NO_FETCH_CONFIG);
			expect(sent).toContain(NO_DISCOVERY_CONFIG);
		} finally {
			server.stop(true);
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a worker never receives the board's GitHub token or data dir (D6)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-worker-"));
		let forwarded: object | null = null;
		// Records the run request, then refuses it: the turn settles as a lost worker.
		const server = Bun.serve({
			port: 0,
			fetch: async (req) => {
				const body: unknown = await req.json();
				if (
					typeof body === "object" &&
					body !== null &&
					"env" in body &&
					typeof body.env === "object" &&
					body.env !== null
				)
					forwarded = body.env;
				return new Response("spawn failed: recorded", { status: 500 });
			},
		});
		const saved = {
			GH_TOKEN: process.env.GH_TOKEN,
			OTTR_DATA_DIR: process.env.OTTR_DATA_DIR,
			OTTR_SERVER_DATA_DIR: process.env.OTTR_SERVER_DATA_DIR,
			OTTR_PROBE_KEPT: process.env.OTTR_PROBE_KEPT,
		};
		process.env.GH_TOKEN = "ghp_board_token";
		process.env.OTTR_DATA_DIR = join(dir, "data");
		process.env.OTTR_SERVER_DATA_DIR = join(dir, "state");
		process.env.OTTR_PROBE_KEPT = "kept"; // stands in for provider keys, which must travel
		try {
			const handle = await startRun({
				...baseOpts(dir, join(dir, "run.log")),
				worker: { urls: [`http://127.0.0.1:${server.port}`], token: "tok" },
			});
			await handle.done;
			expect(forwarded).not.toBeNull();
			expect(forwarded).not.toHaveProperty("GH_TOKEN");
			expect(forwarded).not.toHaveProperty("OTTR_DATA_DIR");
			expect(forwarded).not.toHaveProperty("OTTR_SERVER_DATA_DIR");
			expect(forwarded).toHaveProperty("OTTR_PROBE_KEPT", "kept");
		} finally {
			for (const [k, v] of Object.entries(saved)) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			}
			server.stop(true);
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a worker's forwarded env holds no git credential names (D6)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-worker-"));
		let forwarded: Record<string, string> | null = null;
		const server = Bun.serve({
			port: 0,
			fetch: async (req) => {
				const body: unknown = await req.json();
				if (
					typeof body === "object" &&
					body !== null &&
					"env" in body &&
					typeof body.env === "object" &&
					body.env !== null
				)
					forwarded = body.env as Record<string, string>;
				return new Response("spawn failed: recorded", { status: 500 });
			},
		});
		const names = [
			"GIT_SSH_COMMAND",
			"GIT_CONFIG_COUNT",
			"GIT_CONFIG_KEY_0",
			"GIT_CONFIG_VALUE_0",
			"OTTR_GIT_TOKEN_0",
			"OTTR_GIT_USER_0",
		];
		const keyPath = "/srv/ottr/.tasks/ssh/global";
		const saved: Record<string, string | undefined> = {};
		for (const n of names) {
			saved[n] = process.env[n];
			process.env[n] = keyPath;
		}
		try {
			const handle = await startRun({
				...baseOpts(dir, join(dir, "run.log")),
				worker: { urls: [`http://127.0.0.1:${server.port}`], token: "tok" },
			});
			await handle.done;
			expect(forwarded).not.toBeNull();
			for (const n of names) expect(forwarded).not.toHaveProperty(n);
			// No credential value (here: the key path string) survives anywhere in the payload.
			expect(JSON.stringify(forwarded)).not.toContain(keyPath);
		} finally {
			for (const [k, v] of Object.entries(saved)) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			}
			server.stop(true);
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("githubReadEnv rides the worker request after the ambient token names are gone", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-worker-read-"));
		let body: WorkerRequest | null = null;
		const server = Bun.serve({
			port: 0,
			fetch: async (req) => {
				body = (await req.json()) as WorkerRequest;
				return new Response("spawn failed: recorded", { status: 500 });
			},
		});
		const names = [
			"GH_TOKEN",
			"GITHUB_TOKEN",
			"GH_ENTERPRISE_TOKEN",
			"GITHUB_ENTERPRISE_TOKEN",
		];
		const saved: Record<string, string | undefined> = {};
		for (const n of names) {
			saved[n] = process.env[n];
			process.env[n] = "ambient";
		}
		try {
			const handle = await startRun({
				...baseOpts(dir, join(dir, "run.log")),
				worker: { urls: [`http://127.0.0.1:${server.port}`], token: "tok" },
				githubReadEnv: {
					GH_HOST: "acme.ghe.com",
					GH_ENTERPRISE_TOKEN: "tok-ent",
				},
			});
			await handle.done;
			expect(body).not.toBeNull();
			// The delivered read-only token rides its dedicated field...
			expect(body!.githubReadEnv).toEqual({
				GH_HOST: "acme.ghe.com",
				GH_ENTERPRISE_TOKEN: "tok-ent",
			});
			// ...and no ambient GitHub token name reaches the request env.
			expect(body!.env).not.toHaveProperty("GH_TOKEN");
			expect(body!.env).not.toHaveProperty("GITHUB_TOKEN");
			expect(body!.env).not.toHaveProperty("GH_ENTERPRISE_TOKEN");
			expect(body!.env).not.toHaveProperty("GITHUB_ENTERPRISE_TOKEN");
		} finally {
			for (const n of names) {
				if (saved[n] === undefined) delete process.env[n];
				else process.env[n] = saved[n];
			}
			server.stop(true);
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a worker dispatch without githubReadEnv carries none of the four ambient names", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-worker-ambient-"));
		let forwarded: Record<string, string> | null = null;
		const server = Bun.serve({
			port: 0,
			fetch: async (req) => {
				const body: unknown = await req.json();
				if (
					typeof body === "object" &&
					body !== null &&
					"env" in body &&
					typeof body.env === "object" &&
					body.env !== null
				)
					forwarded = body.env as Record<string, string>;
				return new Response("spawn failed: recorded", { status: 500 });
			},
		});
		const names = [
			"GH_TOKEN",
			"GITHUB_TOKEN",
			"GH_ENTERPRISE_TOKEN",
			"GITHUB_ENTERPRISE_TOKEN",
		];
		const saved: Record<string, string | undefined> = {};
		for (const n of names) {
			saved[n] = process.env[n];
			process.env[n] = "ambient";
		}
		try {
			const handle = await startRun({
				...baseOpts(dir, join(dir, "run.log")),
				worker: { urls: [`http://127.0.0.1:${server.port}`], token: "tok" },
			});
			await handle.done;
			expect(forwarded).not.toBeNull();
			for (const n of names) expect(forwarded).not.toHaveProperty(n);
			expect(JSON.stringify(forwarded)).not.toContain("ambient");
		} finally {
			for (const n of names) {
				if (saved[n] === undefined) delete process.env[n];
				else process.env[n] = saved[n];
			}
			server.stop(true);
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("worker requests exclude production URLs from all environment sources", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-worker-database-"));
		const bodies: WorkerRequest[] = [];
		const server = Bun.serve({
			port: 0,
			fetch: async (req) => {
				bodies.push((await req.json()) as WorkerRequest);
				return new Response("spawn failed: recorded", { status: 500 });
			},
		});
		const inherited = {
			OTTR_DATABASE_URL: crypto.randomUUID(),
			OTTR_TEST_PG_URL: `postgres://localhost/${crypto.randomUUID()}`,
			OTTR_REQUIRE_PG_TESTS: "1",
		};
		const saved = Object.fromEntries(
			Object.keys(inherited).map((key) => [key, process.env[key]]),
		);
		Object.assign(process.env, inherited);
		try {
			for (const supplied of [false, true]) {
				const testEnv = supplied
					? {
							OTTR_DATABASE_URL: crypto.randomUUID(),
							OTTR_TEST_PG_URL: `postgres://localhost/${crypto.randomUUID()}`,
							OTTR_REQUIRE_PG_TESTS: "0",
						}
					: inherited;
				await (
					await startRun({
						...baseOpts(dir, join(dir, "run.log")),
						worker: { urls: [`http://127.0.0.1:${server.port}`], token: "tok" },
						env: supplied ? testEnv : {},
						githubReadEnv: { OTTR_DATABASE_URL: crypto.randomUUID() },
					})
				).done;
				const body = bodies.at(-1)!;
				expect(body.env).not.toHaveProperty("OTTR_DATABASE_URL");
				expect(body.githubReadEnv).not.toHaveProperty("OTTR_DATABASE_URL");
				expect(body.env.OTTR_TEST_PG_URL).toBe(testEnv.OTTR_TEST_PG_URL);
				expect(body.env.OTTR_REQUIRE_PG_TESTS).toBe(
					testEnv.OTTR_REQUIRE_PG_TESTS,
				);
			}
		} finally {
			for (const [key, value] of Object.entries(saved)) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
			server.stop(true);
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("service quota credentials never reach classic requests or identity probes", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-worker-quota-"));
		const bodies: WorkerRequest[] = [];
		const server = Bun.serve({
			port: 0,
			fetch: async (req) => {
				bodies.push((await req.json()) as WorkerRequest);
				return new Response("spawn failed: recorded", { status: 500 });
			},
		});
		const saved = process.env.PIXELLAB_API_TOKEN;
		const ambient = crypto.randomUUID();
		process.env.PIXELLAB_API_TOKEN = ambient;
		try {
			for (const supplied of [false, true]) {
				const primary = crypto.randomUUID();
				const secondary = crypto.randomUUID();
				const ordinary = crypto.randomUUID();
				const readToken = crypto.randomUUID();
				const githubReadEnv = {
					PIXELLAB_API_TOKEN: secondary,
					GH_HOST: "github.com",
					GH_TOKEN: readToken,
				};
				const probes: IdentProbeEnv[] = [];
				await (
					await startRun({
						...baseOpts(dir, join(dir, "run.log")),
						worker: { urls: [`http://127.0.0.1:${server.port}`] },
						env: {
							KEEP_ME: ordinary,
							...(supplied ? { PIXELLAB_API_TOKEN: primary } : {}),
						},
						githubReadEnv,
						gitProbe: async (env) => {
							probes.push(env);
							return { name: true, email: true };
						},
					})
				).done;
				expect(bodies).toHaveLength(supplied ? 2 : 1);
				const body = bodies.at(-1)!;
				expect(body.env).not.toHaveProperty("PIXELLAB_API_TOKEN");
				expect(body.env.KEEP_ME).toBe(ordinary);
				expect(body.githubReadEnv).toEqual({
					GH_HOST: "github.com",
					GH_TOKEN: readToken,
				});
				expect(probes).toHaveLength(1);
				expect(probes[0]!.baseEnv).not.toHaveProperty("PIXELLAB_API_TOKEN");
				expect(probes[0]!.baseEnv?.KEEP_ME).toBe(ordinary);
				for (const secret of [ambient, primary, secondary]) {
					expect(JSON.stringify(body)).not.toContain(secret);
					expect(JSON.stringify(probes)).not.toContain(secret);
				}
				expect(githubReadEnv.PIXELLAB_API_TOKEN).toBe(secondary);
			}
		} finally {
			if (saved === undefined) delete process.env.PIXELLAB_API_TOKEN;
			else process.env.PIXELLAB_API_TOKEN = saved;
			server.stop(true);
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("service quota credentials never reach local launches or identity probes", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-local-quota-"));
		const saved = process.env.PIXELLAB_API_TOKEN;
		const ambient = crypto.randomUUID();
		process.env.PIXELLAB_API_TOKEN = ambient;
		try {
			for (const supplied of [false, true]) {
				const primary = crypto.randomUUID();
				const secondary = crypto.randomUUID();
				const ordinary = crypto.randomUUID();
				const launches: Parameters<RunLauncher>[2][] = [];
				const probes: IdentProbeEnv[] = [];
				await (
					await startRun({
						...baseOpts(dir, join(dir, "run.log")),
						env: {
							KEEP_ME: ordinary,
							...(supplied ? { PIXELLAB_API_TOKEN: primary } : {}),
						},
						githubReadEnv: { PIXELLAB_API_TOKEN: secondary },
						gitProbe: async (env) => {
							probes.push(env);
							return { name: true, email: true };
						},
						launcher: (_command, _args, options) => {
							launches.push(options);
							const fake = new FakeOmp();
							queueMicrotask(() => fake.emit("close", 0));
							return fake as unknown as ChildProcess;
						},
					})
				).done;
				expect(launches).toHaveLength(1);
				expect(probes).toHaveLength(1);
				for (const env of [launches[0]!.env, probes[0]!.baseEnv]) {
					expect(env).not.toHaveProperty("PIXELLAB_API_TOKEN");
					expect(env?.KEEP_ME).toBe(ordinary);
					for (const secret of [ambient, primary, secondary])
						expect(Object.values(env ?? {})).not.toContain(secret);
				}
			}
		} finally {
			if (saved === undefined) delete process.env.PIXELLAB_API_TOKEN;
			else process.env.PIXELLAB_API_TOKEN = saved;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("local children exclude inherited and supplied production URLs but retain test variables", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-local-database-"));
		const inherited = {
			OTTR_DATABASE_URL: crypto.randomUUID(),
			OTTR_TEST_PG_URL: `postgres://localhost/${crypto.randomUUID()}`,
			OTTR_REQUIRE_PG_TESTS: "1",
		};
		const saved = Object.fromEntries(
			Object.keys(inherited).map((key) => [key, process.env[key]]),
		);
		Object.assign(process.env, inherited);
		try {
			for (const supplied of [false, true]) {
				let seen: Parameters<RunLauncher>[2] | undefined;
				const testEnv = supplied
					? {
							OTTR_DATABASE_URL: crypto.randomUUID(),
							OTTR_TEST_PG_URL: `postgres://localhost/${crypto.randomUUID()}`,
							OTTR_REQUIRE_PG_TESTS: "0",
						}
					: inherited;
				await (
					await startRun({
						...baseOpts(dir, join(dir, "run.log")),
						env: supplied ? testEnv : {},
						launcher: (_command, _args, options) => {
							seen = options;
							const fake = new FakeOmp();
							queueMicrotask(() => fake.emit("close", 0));
							return fake as unknown as ChildProcess;
						},
					})
				).done;
				expect(seen).toBeDefined();
				expect(seen!.env).not.toHaveProperty("OTTR_DATABASE_URL");
				expect(seen!.env?.OTTR_TEST_PG_URL).toBe(testEnv.OTTR_TEST_PG_URL);
				expect(seen!.env?.OTTR_REQUIRE_PG_TESTS).toBe(
					testEnv.OTTR_REQUIRE_PG_TESTS,
				);
			}
		} finally {
			for (const [key, value] of Object.entries(saved)) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a local dispatch ignores githubReadEnv", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-local-read-"));
		// The delivered names must be absent from the boot env too: a local run
		// inherits it as-is, and only the delivered env must be provably ignored.
		const saved = {
			GH_HOST: process.env.GH_HOST,
			GH_ENTERPRISE_TOKEN: process.env.GH_ENTERPRISE_TOKEN,
		};
		delete process.env.GH_HOST;
		delete process.env.GH_ENTERPRISE_TOKEN;
		try {
			const seen: Parameters<RunLauncher>[2][] = [];
			const handle = await startRun({
				...baseOpts(dir, join(dir, "run.log")),
				launcher: (_c, _a, options) => {
					seen.push(options);
					const fake = new FakeOmp();
					queueMicrotask(() => fake.emit("close", 0));
					return fake as unknown as ChildProcess;
				},
				githubReadEnv: {
					GH_HOST: "acme.ghe.com",
					GH_ENTERPRISE_TOKEN: "tok-ent",
				},
			});
			await handle.done;
			expect(seen).toHaveLength(1);
			expect(seen[0]?.env).not.toHaveProperty("GH_HOST");
			expect(seen[0]?.env).not.toHaveProperty("GH_ENTERPRISE_TOKEN");
		} finally {
			if (saved.GH_HOST === undefined) delete process.env.GH_HOST;
			else process.env.GH_HOST = saved.GH_HOST;
			if (saved.GH_ENTERPRISE_TOKEN === undefined)
				delete process.env.GH_ENTERPRISE_TOKEN;
			else process.env.GH_ENTERPRISE_TOKEN = saved.GH_ENTERPRISE_TOKEN;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("kill on a worker run settles killed immediately", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-worker-"));
		// A daemon that never answers keeps the run unsettled, which is the kill path.
		const server = Bun.serve({ port: 0, fetch: () => new Promise(() => {}) });
		try {
			const handle = await startRun({
				...baseOpts(dir, join(dir, "run.log")),
				worker: { urls: [`http://127.0.0.1:${server.port}`], token: "tok" },
			});
			await handle.kill();
			const r = await handle.done;
			expect(r.exitCode).toBeNull();
			expect(r.killed).toBe(true);
		} finally {
			server.stop(true);
			rmSync(dir, { recursive: true, force: true });
		}
	}, 15000);

	test("a worker's sentinel stderr tail reaches the result with the lent token redacted", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-worker-"));
		const lent = "sk-ant-oat01-worker-echo-0000";
		const sentinel = {
			[WORKER_DONE]: { exitCode: 1, stderrTail: `401 for ${lent}\n` },
		};
		const server = Bun.serve({
			port: 0,
			fetch: () => new Response(`${JSON.stringify(sentinel)}\n`),
		});
		try {
			const logPath = join(dir, "run.log");
			const r = await (
				await startRun({
					...baseOpts(dir, logPath),
					worker: { urls: [`http://127.0.0.1:${server.port}`], token: "tok" },
					secrets: [lent],
				})
			).done;
			expect(r.exitCode).toBe(1);
			expect(r.stderrTail).toBe("401 for [REDACTED]\n");
			expect(readFileSync(logPath, "utf8")).not.toContain(lent);
		} finally {
			server.stop(true);
			rmSync(dir, { recursive: true, force: true });
		}
	}, 15000);
});

describe("classify workerLost", () => {
	test("first loss queues an automatic resume with '.'", () => {
		const next = classify({
			kind: "work",
			result: result({ workerLost: true, exitCode: null }),
			git: git(),
			target: null,
			previousError: null,
		});
		expect(next.state).toBe("queued");
		expect(next.pendingPrompt).toBe(".");
		expect(next.needsReason).toContain(WORKER_LOST);
	});

	test("a repeat loss within the streak needs you", () => {
		const next = classify({
			kind: "work",
			result: result({ workerLost: true, exitCode: null }),
			git: git(),
			target: null,
			previousError: `${WORKER_LOST} - resuming automatically. Cancel to stop it instead.`,
		});
		expect(next.state).toBe("needs_you");
		expect(next.needsReason).toContain(WORKER_LOST);
	});
});

describe("classify store mount refusal", () => {
	const mountStderr = `worker dispatch failed: worker http://worker:8080 responded 500: turn-uid: Error: ${STORE_MOUNT_BLOCKED}: /root/.omp/agent/agent.db (mode 600); chmod through the mount would change the host file - fix the mode on the host (a+rw on the store file, a+rwx on its folder), then reply`;

	test("the refusal parks needs_you naming the file and the fix", () => {
		const next = classify({
			kind: "work",
			result: result({
				workerLost: true,
				exitCode: null,
				stderrTail: mountStderr,
			}),
			git: git(),
			target: null,
			previousError: `${WORKER_LOST} - resuming automatically. Cancel to stop it instead.`,
		});
		expect(next.state).toBe("needs_you");
		expect(next.needsReason).toContain(STORE_MOUNT_BLOCKED);
		expect(next.needsReason).toContain("/root/.omp/agent/agent.db");
		expect(next.needsReason).toContain("chmod a+rw");
	});

	test("the first refusal parks needs_you without an automatic requeue", () => {
		const next = classify({
			kind: "work",
			result: result({
				workerLost: true,
				exitCode: null,
				stderrTail: mountStderr,
			}),
			git: git(),
			target: null,
			previousError: null,
		});
		expect(next.state).toBe("needs_you");
		expect(next.needsReason).toContain(STORE_MOUNT_BLOCKED);
		expect(next.needsReason).toContain("/root/.omp/agent/agent.db");
	});

	test("a plain lost-worker result without the marker still queues", () => {
		const next = classify({
			kind: "work",
			result: result({
				workerLost: true,
				exitCode: null,
				stderrTail:
					"worker dispatch failed: worker http://worker:8080 connect ECONNREFUSED",
			}),
			git: git(),
			target: null,
			previousError: null,
		});
		expect(next.state).toBe("queued");
		expect(next.pendingPrompt).toBe(".");
	});
});

describe("classify gate slot wait", () => {
	const marker = `${GATE_SLOT_WAIT} position=2`;
	const queuedForSlot: Next = {
		stage: "in_progress",
		state: "queued",
		needsReason: `${GATE_SLOT_WAIT} - the card is queued for the host gate slot and restarts when the slot frees.`,
		pendingPrompt: ".",
	};

	test("a needs_you outcome whose question carries the marker queues the card", () => {
		expect(
			classify({
				kind: "work",
				result: result({
					outcome: outcome({
						status: "needs_you",
						summary: "slot busy",
						question: marker,
					}),
				}),
				git: git(),
				target: "origin/main",
				previousError: null,
			}),
		).toEqual(queuedForSlot);
	});

	test("a needs_you outcome without the marker is untouched", () => {
		expect(
			classify({
				kind: "work",
				result: result({
					outcome: outcome({
						status: "needs_you",
						summary: "stuck",
						question: "which shape do you want?",
					}),
				}),
				git: git(),
				target: "origin/main",
				previousError: null,
			}),
		).toEqual({
			stage: "in_progress",
			state: "needs_you",
			needsReason: "which shape do you want?",
			// Main's resume-waits marker rides the receipt park (docs/specs/
			// resume-waits.md); the gate-slot rule leaves the park untouched.
			resumeWaitOrigin: true,
		});
	});

	test("the rule order stays: the marker outranks an outstanding ask", () => {
		const ask = [
			{
				question: "Which way?",
				options: [{ label: "A" }, { label: "B" }],
				multi: false,
				recommended: null,
				text: false,
			},
		];
		// askedRule sits after gateSlotWaitRule: a queued card never parks on the ask.
		expect(
			classify({
				kind: "work",
				result: result({
					asked: ask,
					outcome: outcome({
						status: "needs_you",
						summary: "slot busy",
						question: marker,
					}),
				}),
				git: git(),
				target: "origin/main",
				previousError: null,
			}),
		).toEqual(queuedForSlot);
	});

	// OTTR-1449: the tool contract says "reason text", and report_outcome has no
	// reason field — the live boards (VELV-357, OTTR-1444) put the marker line at
	// the start of details while the summary stayed human text. The details form
	// is the same candidate; the settle verifies the reservation behind it.
	test("a marker at the start of details queues the card too", () => {
		expect(
			classify({
				kind: "work",
				result: result({
					outcome: outcome({
						status: "needs_you",
						summary: "Suite gate slot still queued (position 6).",
						details: `${marker} — this card is queued for the host gate slot.`,
					}),
				}),
				git: git(),
				target: "origin/main",
				previousError: null,
			}),
		).toEqual(queuedForSlot);
	});

	// OTTR-1482: a free-text park while the board still queues this turn's acquire.
	const freeText = (extra: Partial<Outcome> = {}) =>
		classify({
			kind: "work",
			result: result({
				outcome: outcome({
					status: "needs_you",
					summary: "Queued for the host suite slot; worktree holds work",
					...extra,
				}),
			}),
			git: git(),
			target: "origin/main",
			previousError: null,
			gateSlotQueued: true,
		});

	test("a free-text park with a queued reservation queues the card", () => {
		expect(freeText()).toEqual(queuedForSlot);
	});

	test("a free-text park yields to every tracked wait the report names", () => {
		for (const extra of [
			{ dependsOn: ["OTTR-1"] },
			{ resumeAfter: "2026-12-20T00:00:00Z" },
			{ resumeWhenDone: "OTTR-1" },
			{ question: "Keep it?" },
		]) {
			expect(freeText(extra).state).toBe("needs_you");
		}
		expect(freeText({ dependsOn: [] })).toEqual(queuedForSlot);
	});

	test("a details marker yields to a genuine ask: the question parks, not the queue", () => {
		const ask = [
			{
				question: "Which way?",
				options: [{ label: "A" }, { label: "B" }],
				multi: false,
				recommended: null,
				text: false,
			},
		];
		const next = classify({
			kind: "work",
			result: result({
				asked: ask,
				outcome: outcome({
					status: "needs_you",
					summary: "slot busy",
					details: marker,
				}),
			}),
			git: git(),
			target: "origin/main",
			previousError: null,
		});
		expect(next.state).toBe("needs_you");
		expect(next.needsReason).toContain("Which way?");
	});

	test("a details marker yields to a non-marker question field: the report question parks", () => {
		// Send-back 1 blocker 2: a needs_you report whose question holds a real human
		// question must not queue behind the details marker — the generic park
		// surfaces it (receiptPark keeps the question and marks the resume wait).
		const next = classify({
			kind: "work",
			result: result({
				outcome: outcome({
					status: "needs_you",
					summary: "slot busy",
					details: marker,
					question: "Which shape do you want, A or B?",
				}),
			}),
			git: git(),
			target: "origin/main",
			previousError: null,
		});
		expect(next.state).toBe("needs_you");
		expect(next.needsReason).toBe("Which shape do you want, A or B?");
	});

	test("a marker quoted inside details (not at the start) is no candidate", () => {
		expect(
			classify({
				kind: "work",
				result: result({
					outcome: outcome({
						status: "needs_you",
						summary: "stuck",
						details: `the rule wants ${marker} in the report`,
					}),
				}),
				git: git(),
				target: "origin/main",
				previousError: null,
			}),
		).toEqual({
			stage: "in_progress",
			state: "needs_you",
			needsReason: "stuck",
			resumeWaitOrigin: true,
		});
	});
});

describe("classify interrupted delta round", () => {
	// OTTR-1451 (docs/specs/release-delta-review.md "The interrupted round"): the
	// auto-resume rules re-send the record's frozen board-authored input, and a
	// past-bound verdict parks instead of requeueing.
	const base = "a".repeat(40);
	const head = "b".repeat(40);
	const frozen = deltaReviewPrompt({
		version: "v2.0.0",
		base,
		head,
		commits: 1,
	});
	const retry = { kind: "retry" as const, input: frozen, deltaRetries: 1 };
	const spent = {
		kind: "spent" as const,
		input: frozen,
		reason: deltaRetriesSpentReason(base, head, 2),
	};
	const slotMarker = `${GATE_SLOT_WAIT} position=1`;
	const slotWait = () =>
		result({
			outcome: outcome({
				status: "needs_you",
				summary: "slot busy",
				question: slotMarker,
			}),
		});

	test("a gate-slot wait re-sends the frozen input instead of the continue marker", () => {
		expect(
			classify({
				kind: "work",
				result: slotWait(),
				git: git(),
				target: "origin/main",
				previousError: null,
				deltaRetry: retry,
			}),
		).toEqual({
			stage: "in_progress",
			state: "queued",
			needsReason: `${GATE_SLOT_WAIT} - the card is queued for the host gate slot and restarts when the slot frees.`,
			pendingPrompt: frozen,
		});
	});

	test("a past-bound gate wait re-sends the frozen input: a wait is no stop (OTTR-1491)", () => {
		expect(
			classify({
				kind: "work",
				result: slotWait(),
				git: git(),
				target: "origin/main",
				previousError: null,
				deltaRetry: spent,
			}),
		).toEqual({
			stage: "in_progress",
			state: "queued",
			needsReason: `${GATE_SLOT_WAIT} - the card is queued for the host gate slot and restarts when the slot frees.`,
			pendingPrompt: frozen,
		});
	});

	test("a lost worker re-sends the frozen input instead of the continue marker", () => {
		expect(
			classify({
				kind: "work",
				result: result({
					workerLost: true,
					exitCode: null,
					stderrTail:
						"worker dispatch failed: worker http://worker:8080 connect ECONNREFUSED",
				}),
				git: git(),
				target: "origin/main",
				previousError: null,
				deltaRetry: retry,
			}),
		).toEqual({
			stage: "in_progress",
			state: "queued",
			needsReason: `${WORKER_LOST} - resuming automatically. Cancel to stop it instead.`,
			pendingPrompt: frozen,
		});
	});

	test("a background-wait exit re-sends the frozen input instead of the continuation", () => {
		expect(
			classify({
				kind: "work",
				result: result({ exitCode: 0, sawTerminalEnd: false }),
				git: git(),
				target: "origin/main",
				previousError: null,
				deltaRetry: retry,
			}),
		).toEqual({
			stage: "in_progress",
			state: "queued",
			needsReason: `${BACKGROUND_WAIT} - the run exited and the background job died with it; resuming automatically. Cancel to stop it instead.`,
			pendingPrompt: frozen,
		});
	});

	test("a usage-limit hit re-sends the frozen input instead of the continue marker", () => {
		expect(
			classify({
				kind: "work",
				result: result({
					exitCode: 1,
					sawTerminalEnd: false,
					providerError: "error: usage_limit_reached",
				}),
				git: git(),
				target: "origin/main",
				previousError: null,
				deltaRetry: retry,
			}).pendingPrompt,
		).toBe(frozen);
	});

	test("a first model-restore failure carries the frozen input for its auto-retry", () => {
		expect(
			classify({
				kind: "work",
				result: result({
					exitCode: 1,
					sawTerminalEnd: false,
					providerError: "Could not restore model zai/glm-5.3-flash",
				}),
				git: git(),
				target: "origin/main",
				previousError: null,
				deltaRetry: retry,
			}),
		).toMatchObject({ state: "queued", pendingPrompt: frozen });
	});

	test("an image-rejection quarantine requeue carries the frozen input", () => {
		expect(
			classify({
				kind: "work",
				result: result({
					exitCode: 1,
					sawTerminalEnd: false,
					sessionId: null,
					outcome: null,
					stderrTail: "",
					providerError: null,
				}),
				git: git(),
				target: "origin/main",
				previousError: null,
				images: 2,
				deltaRetry: retry,
			}),
		).toMatchObject({ state: "queued", pendingPrompt: frozen });
	});

	test("a non-delta run keeps every rule's own prompt", () => {
		expect(
			classify({
				kind: "work",
				result: slotWait(),
				git: git(),
				target: "origin/main",
				previousError: null,
			}),
		).toEqual({
			stage: "in_progress",
			state: "queued",
			needsReason: `${GATE_SLOT_WAIT} - the card is queued for the host gate slot and restarts when the slot frees.`,
			pendingPrompt: ".",
		});
	});
});

describe("arch-review changed-line coverage", () => {
	test("createRunSink() redacts stored git secrets from the task log and the stderr tail", () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-sink-"));
		const secret = "glpat-merge-echo-0000";
		setGitSecrets([secret]);
		try {
			const logPath = join(dir, "run.log");
			const sink = createRunSink({ logPath, dataRoot: dir });
			sink.stderr(`remote: denied for ${secret}\n`);
			sink.stdout(`not json ${secret}\n`);
			const log = readFileSync(logPath, "utf8");
			expect(log).not.toContain(secret);
			expect(log).toContain("[REDACTED]");
			expect(sink.tail()).not.toContain(secret);
		} finally {
			setGitSecrets([]);
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("createRunSink() redacts a token split across two writes and two stderr chunks", () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-sink-"));
		const secret = "glpat-split-across-0000";
		setGitSecrets([secret]);
		try {
			const logPath = join(dir, "run.log");
			const sink = createRunSink({ logPath, dataRoot: dir });
			sink.logMark(`push to ${secret.slice(0, 9)}`);
			sink.logMark(`${secret.slice(9)} failed\n`);
			sink.stderr(`remote: ${secret.slice(0, 5)}`);
			sink.stderr(`${secret.slice(5)} denied\n`);
			sink.flush();
			const log = readFileSync(logPath, "utf8");
			expect(log).not.toContain(secret.slice(0, 9));
			expect(log).toContain("push to [REDACTED] failed");
			expect(log).toContain("! remote: [REDACTED] denied");
		} finally {
			setGitSecrets([]);
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a plain local run (a merge turn) gets no git host auth from the server env", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-local-"));
		const names = [
			"GIT_SSH_COMMAND",
			"GIT_CONFIG_COUNT",
			"GIT_CONFIG_KEY_0",
			"GIT_CONFIG_VALUE_0",
			"OTTR_GIT_TOKEN_0",
			"OTTR_GIT_USER_0",
		];
		for (const n of names) process.env[n] = `planted-${n}`;
		try {
			const fake = new FakeOmp();
			const seen: Parameters<RunLauncher>[2][] = [];
			const handle = await startRun({
				cwd: dir,
				prompt: "merge it",
				sessionDir: join(dir, "sessions"),
				extensionPath: join(dir, "ext.ts"),
				resumeId: null,
				logPath: join(dir, "run.log"),
				dataRoot: dir,
				launcher: (_c, _a, options) => {
					seen.push(options);
					queueMicrotask(() => fake.emit("close", 0));
					return fake as unknown as ChildProcess;
				},
			});
			await handle.done;
			// The auth names never survive the strip: no host auth from the server env.
			for (const n of [
				"GIT_SSH_COMMAND",
				"OTTR_GIT_TOKEN_0",
				"OTTR_GIT_USER_0",
			])
				expect(seen[0]!.env).not.toHaveProperty(n);
			// OTTR-1215: a planted count or pair never reaches the session either; the
			// only GIT_CONFIG_* entries the env carries are the gc pins the local
			// dispatch appends after the strip.
			const env = seen[0]!.env;
			expect(env?.GIT_CONFIG_COUNT).toBe("2");
			expect(env?.GIT_CONFIG_KEY_0).toBe("gc.auto");
			expect(env?.GIT_CONFIG_VALUE_0).toBe("0");
			expect(env?.GIT_CONFIG_KEY_1).toBe("maintenance.auto");
			expect(env?.GIT_CONFIG_VALUE_1).toBe("false");
		} finally {
			for (const n of names) delete process.env[n];
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("createRunSink() keeps redacting a token rotated away while the run lasts", () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-sink-"));
		const old = "glpat-rotated-away-0000";
		setGitSecrets([old]);
		try {
			const logPath = join(dir, "run.log");
			const sink = createRunSink({ logPath, dataRoot: dir });
			setGitSecrets(["glpat-new-token-00000"]);
			sink.stderr(`push failed for ${old}\n`);
			sink.flush();
			expect(readFileSync(logPath, "utf8")).not.toContain(old);
			expect(sink.tail()).not.toContain(old);
		} finally {
			setGitSecrets([]);
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("startRun() redacts the lent provider token from the task log and the stderr tail", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-sink-"));
		const lent = "sk-ant-oat01-lent-echo-0000";
		try {
			const fake = new FakeOmp();
			const logPath = join(dir, "run.log");
			const handle = await startRun({
				cwd: dir,
				prompt: "print env",
				sessionDir: join(dir, "sessions"),
				extensionPath: join(dir, "ext.ts"),
				resumeId: null,
				logPath,
				dataRoot: dir,
				env: { ANTHROPIC_OAUTH_TOKEN: lent },
				secrets: [lent],
				launcher: () => {
					queueMicrotask(() => {
						fake.stdout.emit(
							"data",
							Buffer.from(`ANTHROPIC_OAUTH_TOKEN=${lent}\n`),
						);
						fake.stderr.emit("data", Buffer.from(`401 for ${lent}\n`));
						fake.emit("close", 1);
					});
					return fake as unknown as ChildProcess;
				},
			});
			const r = await handle.done;
			const log = readFileSync(logPath, "utf8");
			expect(log).not.toContain(lent);
			expect(log).toContain("ANTHROPIC_OAUTH_TOKEN=[REDACTED]");
			expect(r.stderrTail).not.toContain(lent);
			expect(r.stderrTail).toContain("[REDACTED]");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("createRunSink().result() merges the event-state snapshot with the caller's settle fields", () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-sink-"));
		try {
			const sink = createRunSink({
				logPath: join(dir, "run.log"),
				dataRoot: dir,
			});
			sink.line(JSON.stringify({ type: "session", id: "sess-sink" }));
			sink.line(
				JSON.stringify({
					type: "tool_execution_start",
					toolName: "ask",
					toolCallId: "a1",
					args: {
						questions: [{ question: "Q?", options: [{ label: "y" }] }],
					},
				}),
			);
			sink.line(
				JSON.stringify({
					type: "agent_end",
					isTerminal: true,
					messages: [
						{
							role: "assistant",
							content: [{ type: "text", text: "done text" }],
						},
					],
				}),
			);
			sink.stderr("boom\n");
			const r = sink.result({
				exitCode: 3,
				killed: true,
				stderrTail: sink.tail(),
				dispatch: "local, argv 6, cwd d, pid 1, 2s",
			});
			expect(r).toEqual({
				sessionId: "sess-sink",
				model: null,
				outcome: null,
				asked: [
					{
						question: "Q?",
						options: [{ label: "y" }],
						multi: false,
						recommended: null,
						text: false,
					},
				],
				proposed: null,
				recorded: [],
				approvalRefused: false,
				sawTerminalEnd: true,
				finalText: "done text",
				providerError: null,
				exitCode: 3,
				killed: true,
				stderrTail: "boom\n",
				dispatch: "local, argv 6, cwd d, pid 1, 2s",
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("result(): caller-provided fields override the snapshot fields", () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-sink-"));
		try {
			const sink = createRunSink({
				logPath: join(dir, "run.log"),
				dataRoot: dir,
			});
			sink.line(JSON.stringify({ type: "session", id: "sess-a" }));
			const r = sink.result({
				exitCode: 0,
				killed: false,
				stderrTail: "",
				sessionId: "caller-wins",
			});
			expect(r.sessionId).toBe("caller-wins");
			expect(r.sawTerminalEnd).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test.skipIf(process.platform !== "linux")(
		"createRunSink() refuses a log dir planted as a symlink and writes nothing outside",
		() => {
			const dir = mkdtempSync(join(tmpdir(), "ottr-sink-"));
			const outside = mkdtempSync(join(tmpdir(), "ottr-outside-"));
			try {
				symlinkSync(outside, join(dir, "logs"));
				expect(() =>
					createRunSink({
						logPath: join(dir, "logs", "run.log"),
						dataRoot: dir,
					}),
				).toThrow(/refusing/);
				expect(readdirSync(outside)).toEqual([]);
			} finally {
				rmSync(dir, { recursive: true, force: true });
				rmSync(outside, { recursive: true, force: true });
			}
		},
	);

	test.skipIf(process.platform !== "linux")(
		"createRunSink() refuses a log file planted as a symlink and leaves its target unchanged",
		() => {
			const dir = mkdtempSync(join(tmpdir(), "ottr-sink-"));
			const outside = mkdtempSync(join(tmpdir(), "ottr-outside-"));
			try {
				const target = join(outside, "victim.txt");
				writeFileSync(target, "original\n");
				const logPath = join(dir, "run.log");
				symlinkSync(target, logPath);
				const sink = createRunSink({ logPath, dataRoot: dir });
				expect(() => {
					sink.logMark("planted\n");
					sink.flush();
				}).toThrow(/refusing/);
				expect(readFileSync(target, "utf8")).toBe("original\n");
			} finally {
				rmSync(dir, { recursive: true, force: true });
				rmSync(outside, { recursive: true, force: true });
			}
		},
	);
});

// --- Agent layer pinning (OTTR-451) -----------------------------------------

import * as realOsNamespace from "node:os";
import { homedir as realHomedir } from "node:os";

// Bun caches os.homedir() per process, so a test cannot redirect the worker branch's
// shared-home resolution through $HOME. Patch the module instead; the patch falls back
// to the real homedir whenever testHome is null (reset in every finally).
const realHome = realHomedir(); // captured before the patch (Bun caches homedir anyway)
const realOsSnapshot = { ...realOsNamespace };
let testHome: string | null = null;
mock.module("node:os", () => ({
	...realOsNamespace,
	homedir: () => testHome ?? realHome,
}));

// File-level restore for the node:os patch above (the update-image.test.ts
// pattern, OTTR-1399): re-register the real namespace however the tests ended.
// The patch delegates to the real homedir while testHome is null, so no later
// test file can tell the difference; the restore still removes the seam.
afterAll(() => {
	mock.module("node:os", () => ({ ...realOsSnapshot }));
});

// A compiled worker omp stand-in that reports its env and holds the run open until a
// release file appears, so the test can switch the layer under a live run.
const layerOmpSource = `import { writeFileSync, existsSync, readFileSync } from "node:fs";
writeFileSync(process.env.LAYER_ENV_OUT, JSON.stringify(process.env));
const release = process.env.LAYER_RELEASE;
const t0 = Date.now();
while (!existsSync(release) && Date.now() - t0 < 20000) {}
// OTTR-1132: after the release, read the listed files below HOME (the pinned layer).
const readOut = process.env.LAYER_READ_OUT;
if (readOut) writeFileSync(readOut, JSON.stringify(Object.fromEntries((process.env.LAYER_READ ?? "").split(",").map((p) => [p, readFileSync(process.env.HOME + "/" + p, "utf8")]))));
process.stdout.write(JSON.stringify({ type: "session", id: "sess-layer" }) + "\\n");
process.stdout.write(JSON.stringify({ type: "agent_end", isTerminal: true }) + "\\n");
`;
const layerOmp = compiledFakeOmp(
	"ottr-layer-omp-",
	"layer-omp.exe",
	layerOmpSource,
);

/** A minimal installed layer with its mnemopi config, the shape alate ships. */
function makeLayerDir(home: string, id: string): string {
	const dir = join(home, ".alate", "layers", id);
	mkdirSync(join(dir, ".omp", "agent"), { recursive: true });
	mkdirSync(join(dir, ".omp", "plugins"), { recursive: true });
	mkdirSync(join(dir, ".agents"), { recursive: true });
	writeFileSync(
		join(dir, ".omp", "agent", "config.yml"),
		"model: x\n  backend: mnemopi\n",
	);
	return dir;
}

/** The private per-run layer copy a local run's env pins (OTTR-1466): inside
 * the run scratch, never the live layer dir itself, with the agent dir
 * following the copy. */
function expectRunLayerCopy(
	env: Record<string, string | undefined> | undefined,
	liveLayer: string,
): void {
	const home = env?.HOME ?? "";
	expect(home).not.toBe(realpathSync(liveLayer));
	expect(basename(home)).toBe("layer-home");
	expect(dirname(home)).toContain("ottr-run-");
	expect(env?.PI_CODING_AGENT_DIR).toBe(join(home, ".omp", "agent"));
}

/** Atomic current-switch, the way alate does it: temp symlink + rename. */
function switchCurrentTo(home: string, id: string): void {
	const tmp = join(home, ".alate", `current.${process.pid}.tmp`);
	symlinkSync(join("layers", id), tmp);
	renameSync(tmp, join(home, ".alate", "current"));
}

/** Poll until the predicate holds (the fake omp child signals through files). */
async function until(pred: () => boolean): Promise<void> {
	for (let i = 0; i < 200 && !pred(); i++)
		await new Promise((r) => setTimeout(r, 25));
	if (!pred()) throw new Error("timed out waiting for the fake omp child");
}

/** Poll for the fake omp child's env file until it parses: writeFileSync is not
 * atomic, so existsSync can fire while the write is still landing (the suite
 * read truncated JSON under load). */
async function untilEnv(out: string): Promise<Record<string, string>> {
	await until(() => {
		try {
			JSON.parse(readFileSync(out, "utf8"));
			return true;
		} catch {
			return false;
		}
	});
	return JSON.parse(readFileSync(out, "utf8")) as Record<string, string>;
}

describe("startRun agent layer pinning", () => {
	const ENV_KEYS = [
		"HOME",
		"HINDSIGHT_API_URL",
		"HINDSIGHT_API_TOKEN",
		"OTTR_BOARD_OMP_HOME",
		"GH_TOKEN",
		"PI_CODING_AGENT_DIR",
	];
	function saveEnv(): Record<string, string | undefined> {
		const saved: Record<string, string | undefined> = {};
		for (const k of ENV_KEYS) saved[k] = process.env[k];
		return saved;
	}
	function restoreEnv(saved: Record<string, string | undefined>): void {
		for (const k of ENV_KEYS) {
			if (saved[k] === undefined) delete process.env[k];
			else process.env[k] = saved[k];
		}
	}

	test("worker dispatch pins the current layer: env carries the resolved layer, the registry records it, a switch under the live run never moves it", async () => {
		const saved = saveEnv();
		const shared = mkdtempSync(join(tmpdir(), "ottr-layer-shared-"));
		const aDir = makeLayerDir(shared, "A");
		symlinkSync(aDir, join(shared, ".alate", "current"));
		const rel1 = join(shared, "release-1");
		const out1 = join(shared, "env-1.json");
		const rel2 = join(shared, "release-2");
		const out2 = join(shared, "env-2.json");
		const dir = mkdtempSync(join(tmpdir(), "ottr-layer-run-"));
		const server = serveWorker({ port: 0, ompPath: layerOmp, token: "tok" });
		try {
			testHome = shared; // the worker branch resolves its shared home via homedir()
			process.env.HINDSIGHT_API_URL = "https://hindsight.example/api";
			process.env.GH_TOKEN = "gh-secret";
			delete process.env.OTTR_BOARD_OMP_HOME;
			const workerOpts = (out: string, rel: string) => ({
				cwd: dir,
				prompt: "do it",
				sessionDir: join(dir, "sessions"),
				extensionPath: join(dir, "ext.ts"),
				resumeId: null,
				logPath: join(dir, `run-${basename(out)}.log`),
				dataRoot: dir,
				worker: { urls: [`http://127.0.0.1:${server.port}`], token: "tok" },
				env: { LAYER_ENV_OUT: out, LAYER_RELEASE: rel },
			});

			const h1 = await startRun(workerOpts(out1, rel1));
			expect(h1.pid).toBeNull();
			expect(h1.layerId).toBe("A");
			const env1 = await untilEnv(out1);
			expect(env1.HOME).toBe(realpathSync(aDir));
			expect(env1.PI_CODING_AGENT_DIR).toBe(
				join(realpathSync(aDir), ".omp", "agent"),
			);
			expect(env1.GH_TOKEN).toBeUndefined();
			expect(env1.OTTR_BOARD_OMP_HOME).toBeUndefined();
			// No memoryTokens store on this dispatch: the fleet URL is stripped, and the
			// binding tests below cover the run-bound values (OTTR-1006).
			expect(env1.HINDSIGHT_API_URL).toBeUndefined();
			// The pin registered the layer and never rewrote its config: memory.backend
			// is not layer content (OTTR-453), so the layer ships the backend as installed.
			expect(
				readFileSync(join(aDir, ".omp", "agent", "config.yml"), "utf8"),
			).toContain("  backend: mnemopi");
			expect(readLayerUse(shared).map((e) => e.id)).toEqual(["A"]);

			// Switch current -> B while run 1 holds A open: run 1 stays on A, run 2 pins B.
			const bDir = makeLayerDir(shared, "B");
			switchCurrentTo(shared, "B");
			const h2 = await startRun(workerOpts(out2, rel2));
			expect(h2.layerId).toBe("B");
			const env2 = await untilEnv(out2);
			expect(env1.HOME).toBe(realpathSync(aDir)); // run 1 never moved
			expect(env2.HOME).toBe(realpathSync(bDir));
			expect(env2.PI_CODING_AGENT_DIR).toBe(
				join(realpathSync(bDir), ".omp", "agent"),
			);
			expect(
				readLayerUse(shared)
					.map((e) => e.id)
					.sort(),
			).toEqual(["A", "B"]);

			writeFileSync(rel1, "go\n");
			writeFileSync(rel2, "go\n");
			const [r1, r2] = await Promise.all([h1.done, h2.done]);
			expect(r1.exitCode).toBe(0);
			expect(r2.exitCode).toBe(0);
			// Both runs settled: the registry drops both ids, so clean-up may run.
			expect(readLayerUse(shared)).toEqual([]);
		} finally {
			server.stop(true);
			testHome = null;
			restoreEnv(saved);
			rmSync(shared, { recursive: true, force: true, maxRetries: 5 });
			rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
		}
	}, 30_000);

	test("local dispatch pins the board home's current layer", async () => {
		const saved = saveEnv();
		const board = mkdtempSync(join(tmpdir(), "ottr-layer-board-"));
		const dir = mkdtempSync(join(tmpdir(), "ottr-layer-local-"));
		try {
			const aDir = makeLayerDir(board, "A");
			symlinkSync(aDir, join(board, ".alate", "current"));
			process.env.OTTR_BOARD_OMP_HOME = board;
			process.env.HINDSIGHT_API_URL = "https://hindsight.example/api";
			delete process.env.PI_CODING_AGENT_DIR;
			delete process.env.GH_TOKEN;
			const seen: Parameters<RunLauncher>[2][] = [];
			const launcher: RunLauncher = (_c, _a, options) => {
				seen.push(options);
				const fake = new FakeOmp();
				queueMicrotask(() => fake.emit("close", 0));
				return fake as unknown as ChildProcess;
			};
			const logPath = join(dir, "run.log");
			const handle = await startRun({
				cwd: dir,
				prompt: "do it",
				sessionDir: join(dir, "sessions"),
				extensionPath: null,
				resumeId: null,
				logPath,
				dataRoot: dir,
				launcher,
			});
			expect(handle.layerId).toBe("A");
			await handle.done;
			expect(seen).toHaveLength(1);
			// OTTR-1466: the local run's HOME is the private per-run copy of the
			// pinned layer, never the live layer directory itself.
			expectRunLayerCopy(seen[0]?.env, aDir);
			// The run settled: the board home's registry is empty again.
			expect(readLayerUse(board)).toEqual([]);
		} finally {
			restoreEnv(saved);
			rmSync(board, { recursive: true, force: true, maxRetries: 5 });
			rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
		}
	});

	test("a hindsight worker dispatch carries a per-run memory token bound to the project's bank", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-worker-memtok-"));
		const out = join(dir, "env.json");
		const rel = join(dir, "release");
		// The real daemon runs runChildEnv: the container-side seed below must not take
		// the request's bound values (OTTR-1006 send-back: the strip now runs before the
		// merge), and the fake omp dumps the env it actually received.
		const server = serveWorker({ port: 0, ompPath: layerOmp, token: "tok" });
		const tokens = new VmTokens({ file: null });
		const saved = saveEnv();
		try {
			// Container-style seeds, as docker-compose.yml sets them on the worker.
			process.env.HINDSIGHT_API_URL = "http://hindsight.local:8888";
			process.env.HINDSIGHT_API_TOKEN = "tenant-secret";
			const { done } = await startRun({
				cwd: dir,
				prompt: "do it",
				sessionDir: join(dir, "sessions"),
				extensionPath: join(dir, "ext.ts"),
				resumeId: null,
				logPath: join(dir, "run.log"),
				dataRoot: dir,
				worker: { urls: [`http://127.0.0.1:${server.port}`], token: "tok" },
				launcher: (() => {
					throw new Error("a worker turn must never spawn locally");
				}) as RunLauncher,
				memoryTokens: tokens,
				env: { LAYER_ENV_OUT: out, LAYER_RELEASE: rel },
				board: {
					url: "http://ottr:8080",
					token: "boot-token",
					project: "velvarr",
					taskId: "T-9",
				},
			});
			const env = await untilEnv(out);
			expect(env.HINDSIGHT_API_URL).toBe("http://ottr:8080/hindsight");
			expect(env.HINDSIGHT_BANK_ID).toBe("ottr-velvarr");
			expect(env.HINDSIGHT_SCOPING).toBe("global");
			const token = env.HINDSIGHT_API_TOKEN;
			expect(token).toMatch(/^[0-9a-f]{64}$/);
			// The grant binds the token to the run's project for /hindsight.
			expect(tokens.check(token)?.project).toBe("velvarr");
			// The tenant credential never reaches the turn: no env value carries it.
			expect(Object.values(env)).not.toContain("tenant-secret");
			// Settled: the token is revoked, so a captured env stops working.
			writeFileSync(rel, "go\n");
			const r = await done;
			expect(r.exitCode).toBe(0);
			expect(tokens.check(token)).toBeNull();
		} finally {
			restoreEnv(saved);
			server.stop(true);
			rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
		}
	}, 30_000);

	test("a run with memoryOff gets the off overlay, no memory token and no HINDSIGHT env", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-memoff-"));
		const saved = saveEnv();
		const savedData = process.env.OTTR_DATA_DIR;
		try {
			process.env.HINDSIGHT_API_URL = "http://hindsight.local:8888";
			process.env.HINDSIGHT_API_TOKEN = "tenant-secret";
			process.env.OTTR_DATA_DIR = dir;
			let issued = 0;
			const tokens = new VmTokens({ file: null });
			const issue = tokens.issue.bind(tokens);
			tokens.issue = (grant) => {
				issued++;
				return issue(grant);
			};
			let argv: readonly string[] = [];
			let env: NodeJS.ProcessEnv = {};
			const handle = await startRun({
				cwd: dir,
				prompt: "do it",
				sessionDir: join(dir, "sessions"),
				extensionPath: null,
				resumeId: null,
				logPath: join(dir, "run.log"),
				dataRoot: dir,
				launcher: ((_c, args, options) => {
					argv = args;
					env = options.env ?? {};
					const fake = new FakeOmp();
					queueMicrotask(() => fake.emit("close", 0));
					return fake as unknown as ChildProcess;
				}) as RunLauncher,
				memoryTokens: tokens,
				memoryOff: true,
				board: {
					url: "http://ottr:8080",
					token: "boot-token",
					project: "velvarr",
					taskId: "T-9",
				},
			});
			await handle.done;
			expect(issued).toBe(0);
			expect(Object.keys(env).filter((k) => k.startsWith("HINDSIGHT"))).toEqual(
				[],
			);
			const overlay = join(dir, "omp-memory-off.yml");
			expect(argv).toContain(overlay);
			expect(argv).not.toContain(join(dir, "omp-memory.yml"));
			expect(readFileSync(overlay, "utf8")).toBe("memory:\n  backend: off\n");
		} finally {
			restoreEnv(saved);
			if (savedData === undefined) delete process.env.OTTR_DATA_DIR;
			else process.env.OTTR_DATA_DIR = savedData;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a hindsight local run carries the same binding and revokes at settle", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-local-memtok-"));
		const tokens = new VmTokens({ file: null });
		const saved = saveEnv();
		try {
			process.env.HINDSIGHT_API_URL = "http://hindsight.local:8888";
			process.env.HINDSIGHT_API_TOKEN = "tenant-secret";
			const seen: Parameters<RunLauncher>[2][] = [];
			const launcher: RunLauncher = (_c, _a, options) => {
				seen.push(options);
				const fake = new FakeOmp();
				queueMicrotask(() => fake.emit("close", 0));
				return fake as unknown as ChildProcess;
			};
			const handle = await startRun({
				cwd: dir,
				prompt: "do it",
				sessionDir: join(dir, "sessions"),
				extensionPath: null,
				resumeId: null,
				logPath: join(dir, "run.log"),
				dataRoot: dir,
				launcher,
				memoryTokens: tokens,
				board: {
					url: "http://127.0.0.1:4747",
					token: "boot-token",
					project: "velvarr",
					taskId: "T-10",
				},
			});
			await handle.done;
			expect(seen).toHaveLength(1);
			const env = seen[0]!.env!;
			expect(env.HINDSIGHT_API_URL).toBe("http://127.0.0.1:4747/hindsight");
			expect(env.HINDSIGHT_BANK_ID).toBe("ottr-velvarr");
			expect(env.HINDSIGHT_SCOPING).toBe("global");
			expect(env.HINDSIGHT_API_TOKEN).toMatch(/^[0-9a-f]{64}$/);
			expect(Object.values(env)).not.toContain("tenant-secret");
		} finally {
			restoreEnv(saved);
			rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
		}
	});

	test("a stripBoard retro run keeps its memory binding, and the token files no cards", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-retro-memtok-"));
		const bodies: WorkerRequest[] = [];
		const { promise: release, resolve: unblock } =
			Promise.withResolvers<void>();
		const arrived = Promise.withResolvers<void>();
		const server = Bun.serve({
			port: 0,
			fetch: async (req) => {
				bodies.push((await req.json()) as WorkerRequest);
				arrived.resolve();
				await release;
				return new Response(
					`${JSON.stringify({ [WORKER_DONE]: { exitCode: 0, stderrTail: "" } })}\n`,
				);
			},
		});
		const tokens = new VmTokens({ file: null });
		const saved = saveEnv();
		try {
			process.env.HINDSIGHT_API_URL = "http://hindsight.local:8888";
			process.env.HINDSIGHT_API_TOKEN = "tenant-secret";
			const { done } = await startRun({
				cwd: dir,
				prompt: "retro it",
				sessionDir: join(dir, "sessions"),
				extensionPath: join(dir, "ext.ts"),
				resumeId: null,
				logPath: join(dir, "run.log"),
				dataRoot: dir,
				worker: { urls: [`http://127.0.0.1:${server.port}`], token: "tok" },
				launcher: (() => {
					throw new Error("a worker turn must never spawn locally");
				}) as RunLauncher,
				memoryTokens: tokens,
				stripBoard: true,
				project: "velvarr",
				board: {
					url: "http://ottr:8080",
					token: "boot-token",
					project: "velvarr",
					taskId: "T-12",
				},
			});
			await arrived.promise;
			expect(bodies).toHaveLength(1);
			const env = bodies[0]!.env;
			// stripBoard strips the board coordinates even when the board URL exists:
			// the retro run holds only its memory token, never the boot token.
			expect(env.OTTR_BOARD_TOKEN).toBeUndefined();
			expect(env.OTTR_BOARD_URL).toBeUndefined();
			expect(env.HINDSIGHT_API_URL).toBe("http://ottr:8080/hindsight");
			expect(env.HINDSIGHT_BANK_ID).toBe("ottr-velvarr");
			expect(env.HINDSIGHT_SCOPING).toBe("global");
			const token = env.HINDSIGHT_API_TOKEN;
			expect(token).toMatch(/^[0-9a-f]{64}$/);
			// memoryOnly keeps the card walls closed for this token (src/app.ts):
			// a retro run files no cards, verdicts or sandbox runs with it.
			const grant = tokens.check(token);
			expect(grant?.memoryOnly).toBe(true);
			expect(grant?.project).toBe("velvarr");
			unblock();
			expect((await done).exitCode).toBe(0);
			expect(tokens.check(token)).toBeNull();
		} finally {
			restoreEnv(saved);
			server.stop(true);
			rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
		}
	}, 30_000);

	test("a mnemopi deployment binds nothing; a project-less hindsight run logs why", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-memtok-off-"));
		const tokens = new VmTokens({ file: null });
		const saved = saveEnv();
		try {
			process.env.HINDSIGHT_API_TOKEN = "tenant-secret";
			delete process.env.HINDSIGHT_API_URL;
			const seen: Parameters<RunLauncher>[2][] = [];
			const launcher: RunLauncher = (_c, _a, options) => {
				seen.push(options);
				const fake = new FakeOmp();
				queueMicrotask(() => fake.emit("close", 0));
				return fake as unknown as ChildProcess;
			};
			const base = {
				cwd: dir,
				prompt: "do it",
				sessionDir: join(dir, "sessions"),
				extensionPath: null,
				resumeId: null,
				dataRoot: dir,
				launcher,
				memoryTokens: tokens,
			};
			// Run 1: mnemopi deployment (no URL) — a bound board, but no hindsight env.
			await (
				await startRun({
					...base,
					logPath: join(dir, "mnemopi.log"),
					board: {
						url: "http://127.0.0.1:4747",
						token: "boot-token",
						project: "velvarr",
						taskId: "T-11",
					},
				})
			).done;
			// Run 2: hindsight deployment, project-less run — no env, and the log says why.
			process.env.HINDSIGHT_API_URL = "http://hindsight.local:8888";
			await (await startRun({ ...base, logPath: join(dir, "noproject.log") }))
				.done;
			expect(seen).toHaveLength(2);
			for (const options of seen) {
				expect(options.env?.HINDSIGHT_API_TOKEN).toBeUndefined();
				expect(options.env?.HINDSIGHT_API_URL).toBeUndefined();
				expect(options.env?.HINDSIGHT_BANK_ID).toBeUndefined();
			}
			// Run 1 logged nothing (a FakeOmp run with no output may never create the
			// log file); run 2's skip note must reach its log.
			expect(readFileSync(join(dir, "noproject.log"), "utf8")).toContain(
				"hindsight memory off for this run: the run has no project",
			);
		} finally {
			restoreEnv(saved);
			rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
		}
	});

	test("stripGithubToken: a local child runs without GH_TOKEN and GITHUB_TOKEN; other local runs keep GH_TOKEN", async () => {
		const saved = saveEnv();
		const savedGithub = process.env.GITHUB_TOKEN;
		const dir = mkdtempSync(join(tmpdir(), "ottr-strip-gh-"));
		try {
			process.env.GH_TOKEN = "ghp_board_token";
			process.env.GITHUB_TOKEN = "ghp_other";
			const seen: Parameters<RunLauncher>[2][] = [];
			const launcher: RunLauncher = (_c, _a, options) => {
				seen.push(options);
				const fake = new FakeOmp();
				queueMicrotask(() => fake.emit("close", 0));
				return fake as unknown as ChildProcess;
			};
			const run = async (stripGithubToken: boolean) =>
				(
					await startRun({
						cwd: dir,
						prompt: "do it",
						sessionDir: join(dir, "sessions"),
						extensionPath: null,
						resumeId: null,
						logPath: join(dir, `run-${stripGithubToken}.log`),
						dataRoot: dir,
						launcher,
						stripGithubToken,
					})
				).done;
			await run(true);
			await run(false);
			expect(seen).toHaveLength(2);
			expect(seen[0]?.env).not.toHaveProperty("GH_TOKEN");
			expect(seen[0]?.env).not.toHaveProperty("GITHUB_TOKEN");
			// A merge turn runs locally too and needs the token for its push.
			expect(seen[1]?.env?.GH_TOKEN).toBe("ghp_board_token");
		} finally {
			restoreEnv(saved);
			if (savedGithub === undefined) delete process.env.GITHUB_TOKEN;
			else process.env.GITHUB_TOKEN = savedGithub;
			rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
		}
	});

	test("no layer: the env stays exactly as today and no warning is logged", async () => {
		const saved = saveEnv();
		const board = mkdtempSync(join(tmpdir(), "ottr-layer-flat-"));
		const dir = mkdtempSync(join(tmpdir(), "ottr-layer-nolayer-"));
		try {
			process.env.OTTR_BOARD_OMP_HOME = board;
			delete process.env.PI_CODING_AGENT_DIR;
			const seen: Parameters<RunLauncher>[2][] = [];
			const launcher: RunLauncher = (_c, _a, options) => {
				seen.push(options);
				const fake = new FakeOmp();
				queueMicrotask(() => fake.emit("close", 0));
				return fake as unknown as ChildProcess;
			};
			const logPath = join(dir, "run.log");
			const handle = await startRun({
				cwd: dir,
				prompt: "do it",
				sessionDir: join(dir, "sessions"),
				extensionPath: null,
				resumeId: null,
				logPath,
				dataRoot: dir,
				launcher,
			});
			expect(handle.layerId).toBeNull();
			await handle.done;
			expect(seen).toHaveLength(1);
			expect(seen[0]?.env?.HOME).toBe(board); // the flat board home, unchanged
			expect(seen[0]?.env?.PI_CODING_AGENT_DIR).toBeUndefined();
			// No warning mark: a missing layer is the normal migration state, not a failure.
			expect(existsSync(logPath)).toBe(false);
		} finally {
			restoreEnv(saved);
			rmSync(board, { recursive: true, force: true, maxRetries: 5 });
			rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
		}
	});

	test("a broken current link: warning mark logged, the run falls back to the flat home", async () => {
		const saved = saveEnv();
		const board = mkdtempSync(join(tmpdir(), "ottr-layer-broken-"));
		const dir = mkdtempSync(join(tmpdir(), "ottr-layer-brokenrun-"));
		try {
			mkdirSync(join(board, ".alate"), { recursive: true });
			symlinkSync(join("layers", "gone"), join(board, ".alate", "current"));
			process.env.OTTR_BOARD_OMP_HOME = board;
			delete process.env.PI_CODING_AGENT_DIR;
			const seen: Parameters<RunLauncher>[2][] = [];
			const launcher: RunLauncher = (_c, _a, options) => {
				seen.push(options);
				const fake = new FakeOmp();
				queueMicrotask(() => fake.emit("close", 0));
				return fake as unknown as ChildProcess;
			};
			const logPath = join(dir, "run.log");
			const handle = await startRun({
				cwd: dir,
				prompt: "do it",
				sessionDir: join(dir, "sessions"),
				extensionPath: null,
				resumeId: null,
				logPath,
				dataRoot: dir,
				launcher,
			});
			expect(handle.layerId).toBeNull();
			await handle.done;
			expect(seen).toHaveLength(1);
			expect(seen[0]?.env?.HOME).toBe(board); // flat fallback
			expect(seen[0]?.env?.PI_CODING_AGENT_DIR).toBeUndefined();
			expect(readFileSync(logPath, "utf8")).toContain(
				"! agent layer pin failed (broken); running the flat home",
			);
		} finally {
			restoreEnv(saved);
			rmSync(board, { recursive: true, force: true, maxRetries: 5 });
			rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
		}
	});

	test("a failed prepare: the mark line carries the refusal text", async () => {
		const saved = saveEnv();
		const board = mkdtempSync(join(tmpdir(), "ottr-layer-prepare-"));
		const dir = mkdtempSync(join(tmpdir(), "ottr-layer-preparerun-"));
		try {
			// `.omp/agent` as a regular file fails the prepare the way a planted link
			// does (refusing): the mark must name the cause, not only the reason.
			const layer = join(board, ".alate", "layers", "bad");
			mkdirSync(join(layer, ".omp"), { recursive: true });
			writeFileSync(join(layer, ".omp", "agent"), "not a dir\n");
			symlinkSync(layer, join(board, ".alate", "current"));
			process.env.OTTR_BOARD_OMP_HOME = board;
			delete process.env.PI_CODING_AGENT_DIR;
			const seen: Parameters<RunLauncher>[2][] = [];
			const launcher: RunLauncher = (_c, _a, options) => {
				seen.push(options);
				const fake = new FakeOmp();
				queueMicrotask(() => fake.emit("close", 0));
				return fake as unknown as ChildProcess;
			};
			const logPath = join(dir, "run.log");
			const handle = await startRun({
				cwd: dir,
				prompt: "do it",
				sessionDir: join(dir, "sessions"),
				extensionPath: null,
				resumeId: null,
				logPath,
				dataRoot: dir,
				launcher,
			});
			expect(handle.layerId).toBeNull();
			await handle.done;
			expect(seen[0]?.env?.HOME).toBe(board); // flat fallback
			const log = readFileSync(logPath, "utf8");
			expect(log).toContain("! agent layer pin failed (prepare: refusing ");
			expect(log).toContain("a symlink or not a directory");
		} finally {
			restoreEnv(saved);
			rmSync(board, { recursive: true, force: true, maxRetries: 5 });
			rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
		}
	});

	test("http400Dirs follows each home's current layer (moment-in-time)", () => {
		// White-box: the reader must include a layer dir's http-400 root alongside the flat
		// homes. Exercised through findHttp400Rejection with the board home pinned to a temp
		// home whose layer holds the entry.
		const saved = saveEnv();
		const board = mkdtempSync(join(tmpdir(), "http400-layer-"));
		try {
			const layer = makeLayerDir(board, "L");
			symlinkSync(layer, join(board, ".alate", "current"));
			const logs = join(layer, ".omp", "logs", "http-400-requests");
			mkdirSync(logs, { recursive: true });
			writeFileSync(join(logs, "9791198198684-layer.json"), "{}");
			process.env.OTTR_BOARD_OMP_HOME = board;
			expect(
				findHttp400Rejection({ from: 9791198198000, to: 9791198199000 }),
			).toBe("9791198198684-layer.json");
		} finally {
			restoreEnv(saved);
			rmSync(board, { recursive: true, force: true, maxRetries: 5 });
		}
	});
	test("a worker dispatch failure unregisters the pinned layer from the registry", async () => {
		const saved = saveEnv();
		const shared = mkdtempSync(join(tmpdir(), "ottr-layer-dead-"));
		mkdirSync(join(shared, ".alate", "layers", "A", ".omp", "agent"), {
			recursive: true,
		});
		symlinkSync(join("layers", "A"), join(shared, ".alate", "current"));
		const dir = mkdtempSync(join(tmpdir(), "ottr-layer-dead-run-"));
		// A server that was stopped: the port refuses connections immediately.
		const dead = Bun.serve({ port: 0, fetch: () => new Response("x") });
		const deadUrl = `http://127.0.0.1:${dead.port}`;
		dead.stop(true);
		try {
			testHome = shared; // the worker branch resolves its shared home via homedir()
			let spawned = 0;
			const launcher: RunLauncher = () => {
				spawned++;
				const fake = new FakeOmp();
				queueMicrotask(() => fake.emit("close", 0));
				return fake as unknown as ChildProcess;
			};
			const r = await (
				await startRun({
					cwd: dir,
					prompt: "p",
					sessionDir: join(dir, "sessions"),
					extensionPath: join(dir, "ext.ts"),
					resumeId: null,
					logPath: join(dir, "run.log"),
					dataRoot: dir,
					worker: { urls: [deadUrl] },
					launcher,
				})
			).done;
			expect(spawned).toBe(0); // fail closed: never run a worker turn locally
			expect(r.workerLost).toBe(true);
			// The failed dispatch released the layer: alate's clean-up sees no in-use entry.
			expect(readLayerUse(shared)).toEqual([]);
		} finally {
			restoreEnv(saved);
			testHome = null;
			rmSync(shared, { recursive: true, force: true, maxRetries: 5 });
			rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
		}
	});
});

// --- Layer leases (OTTR-1132) ------------------------------------------------

describe("startRun layer leases (OTTR-1132)", () => {
	type Opts = Parameters<typeof startRun>[0];
	const KEYS = [
		"OTTR_BOARD_OMP_HOME",
		"PI_CODING_AGENT_DIR",
		"OTTR_DATA_DIR",
		"OTTR_WORKERS_HOME",
	];

	/** One temp home that is both the board home and the shared home, so local, worker
	 * and VM runs lease from one registry. Every held run registers its release in
	 * `cleanups`; the finally releases and awaits each natural exit, also after a failed
	 * assertion. Nothing here deletes a file or kills a process. */
	async function inLeaseHome(
		fn: (
			home: string,
			run: string,
			cleanups: (() => Promise<unknown>)[],
		) => Promise<void>,
	): Promise<void> {
		const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
		const home = mkdtempSync(join(tmpdir(), "ottr-lease-home-"));
		const run = mkdtempSync(join(tmpdir(), "ottr-lease-run-"));
		const cleanups: (() => Promise<unknown>)[] = [];
		try {
			for (const k of KEYS) delete process.env[k];
			testHome = home;
			await fn(home, run, cleanups);
		} finally {
			await Promise.allSettled(cleanups.map((c) => c()));
			testHome = null;
			for (const k of KEYS) {
				if (saved[k] === undefined) delete process.env[k];
				else process.env[k] = saved[k];
			}
		}
	}

	/** Distinct leased ids through the public reader. */
	const leased = (home: string): string[] =>
		[...new Set(readLayerUse(home).map((e) => e.id))].sort();

	/** The ids Alate reads: in-use.json keeps exactly {layers:[{id,since}]}. */
	function publicIds(home: string): string[] {
		const file = join(home, ".alate", "in-use.json");
		if (!existsSync(file)) return [];
		const raw = JSON.parse(readFileSync(file, "utf8")) as {
			layers: { id: string; since: number }[];
		};
		expect(Object.keys(raw)).toEqual(["layers"]);
		for (const e of raw.layers) {
			expect(Object.keys(e).sort()).toEqual(["id", "since"]);
			expect(typeof e.since).toBe("number");
		}
		return [...new Set(raw.layers.map((e) => e.id))].sort();
	}

	/** Alate's clean-up rule (docs/specs/agent-layer-switch.md): a layer may go only when it
	 * is not current, not the previous layer, and absent from in-use.json. */
	function deletable(home: string, previous: string): string[] {
		const current = basename(realpathSync(join(home, ".alate", "current")));
		const inUse = new Set(publicIds(home));
		return readdirSync(join(home, ".alate", "layers"))
			.filter((id) => id !== current && id !== previous && !inUse.has(id))
			.sort();
	}

	function localOpts(
		run: string,
		name: string,
		over: Partial<Opts> = {},
	): Opts {
		return {
			cwd: run,
			prompt: "do it",
			sessionDir: join(run, "sessions"),
			extensionPath: null,
			resumeId: null,
			logPath: join(run, `${name}.log`),
			dataRoot: run,
			memoryConfigPath: null,
			...over,
		};
	}

	const realLaunch: RunLauncher = (_c, a, options) =>
		spawn(layerOmp, a, options);

	/** A real layer-omp child (local, or on `worker`) that runs until its release file
	 * appears; `settle` writes the file and awaits the natural exit. */
	async function heldReal(
		run: string,
		name: string,
		cleanups: (() => Promise<unknown>)[],
		o: { worker?: string; env?: Record<string, string> } = {},
	) {
		const out = join(run, `${name}.env.json`);
		const release = join(run, `${name}.release`);
		const handle = await startRun(
			localOpts(run, name, {
				env: { LAYER_ENV_OUT: out, LAYER_RELEASE: release, ...o.env },
				...(o.worker === undefined
					? { launcher: realLaunch }
					: {
							worker: { urls: [o.worker], token: "tok" },
							extensionPath: join(run, "ext.ts"),
						}),
			}),
		);
		const settle = async () => {
			writeFileSync(release, "go\n");
			return handle.done;
		};
		cleanups.push(settle);
		const env = await untilEnv(out);
		return { handle, env, settle };
	}

	/** A FakeOmp-held local run; `settle` emits close and awaits the result. */
	async function heldFake(
		run: string,
		name: string,
		cleanups: (() => Promise<unknown>)[],
	) {
		const fake = new FakeOmp();
		const handle = await startRun(
			localOpts(run, name, {
				launcher: () => fake as unknown as ChildProcess,
			}),
		);
		const settle = async () => {
			fake.emit("close", 0);
			return handle.done;
		};
		cleanups.push(settle);
		return { handle, settle };
	}

	test("overlapping local runs on one layer: the first settle keeps the lease, the last clears it, layer B stays independent", async () => {
		await inLeaseHome(async (home, run, cleanups) => {
			const aDir = makeLayerDir(home, "A");
			switchCurrentTo(home, "A");
			const a1 = await heldReal(run, "a1", cleanups);
			const a2 = await heldReal(run, "a2", cleanups);
			expect(a1.handle.layerId).toBe("A");
			expect(a2.handle.layerId).toBe("A");
			// Each local run holds its own private copy of A (OTTR-1466).
			expectRunLayerCopy(a1.env, aDir);
			expectRunLayerCopy(a2.env, aDir);
			expect(a1.env.HOME).not.toBe(a2.env.HOME);
			expect(leased(home)).toEqual(["A"]);
			const bDir = makeLayerDir(home, "B");
			switchCurrentTo(home, "B");
			const b = await heldReal(run, "b", cleanups);
			expect(b.handle.layerId).toBe("B");
			expectRunLayerCopy(b.env, bDir);
			expect(leased(home)).toEqual(["A", "B"]);

			expect((await a1.settle()).exitCode).toBe(0);
			// a2 still reads A: a1's release drops only a1's holder.
			expect(leased(home)).toEqual(["A", "B"]);
			expect(publicIds(home)).toEqual(["A", "B"]);
			expect((await a2.settle()).exitCode).toBe(0);
			expect(leased(home)).toEqual(["B"]);
			expect((await b.settle()).exitCode).toBe(0);
			expect(leased(home)).toEqual([]);
		});
	}, 30_000);

	test("a local spawn error settles once and releases only its own lease, even when close follows", async () => {
		await inLeaseHome(async (home, run, cleanups) => {
			makeLayerDir(home, "A");
			switchCurrentTo(home, "A");
			const holder = await heldFake(run, "holder", cleanups);
			const fake = new FakeOmp();
			const failed = await startRun(
				localOpts(run, "enoent", {
					launcher: () => fake as unknown as ChildProcess,
				}),
			);
			expect(failed.layerId).toBe("A");
			fake.emit("error", new Error("spawn omp ENOENT"));
			fake.emit("close", null); // a second settle call must not release again
			expect((await failed.done).exitCode).toBeNull();
			expect(leased(home)).toEqual(["A"]);
			await holder.settle();
			expect(leased(home)).toEqual([]);
		});
	});

	test("overlapping worker runs on one layer: the first settle and a lost dispatch keep the lease, the last clears it", async () => {
		await inLeaseHome(async (home, run, cleanups) => {
			const aDir = makeLayerDir(home, "A");
			switchCurrentTo(home, "A");
			const server = serveWorker({ port: 0, ompPath: layerOmp, token: "tok" });
			const url = `http://127.0.0.1:${server.port}`;
			// A server that was stopped: the port refuses connections immediately.
			const dead = Bun.serve({ port: 0, fetch: () => new Response("x") });
			const deadUrl = `http://127.0.0.1:${dead.port}`;
			dead.stop(true);
			cleanups.push(async () => server.stop());
			const w1 = await heldReal(run, "w1", cleanups, { worker: url });
			const w2 = await heldReal(run, "w2", cleanups, { worker: url });
			expect(w1.handle.layerId).toBe("A");
			expect(w1.env.HOME).toBe(realpathSync(aDir));
			expect(w2.env.HOME).toBe(realpathSync(aDir));
			expect(leased(home)).toEqual(["A"]);

			const lost = await (
				await startRun(
					localOpts(run, "lost", {
						worker: { urls: [deadUrl] },
						extensionPath: join(run, "ext.ts"),
					}),
				)
			).done;
			expect(lost.workerLost).toBe(true);
			expect(leased(home)).toEqual(["A"]);

			const bDir = makeLayerDir(home, "B");
			switchCurrentTo(home, "B");
			const wb = await heldReal(run, "wb", cleanups, { worker: url });
			expect(wb.env.HOME).toBe(realpathSync(bDir));

			expect((await w1.settle()).exitCode).toBe(0);
			expect(leased(home)).toEqual(["A", "B"]);
			expect((await w2.settle()).exitCode).toBe(0);
			// The worker side may release its own child lease a moment after the result.
			await until(() => leased(home).join() === "B");
			expect((await wb.settle()).exitCode).toBe(0);
			await until(() => leased(home).length === 0);
		});
	}, 30_000);

	test("isolated retention: a live holder keeps A through three switches and reads its own bytes; the last settle frees A", async () => {
		await inLeaseHome(async (home, run, cleanups) => {
			const aDir = makeLayerDir(home, "A");
			const skill = join(aDir, ".agents", "skills", "keep", "SKILL.md");
			mkdirSync(dirname(skill), { recursive: true });
			writeFileSync(skill, "---\nname: keep\n---\nA skill bytes\n");
			const installed = {
				".omp/agent/config.yml": readFileSync(
					join(aDir, ".omp", "agent", "config.yml"),
					"utf8",
				),
				".agents/skills/keep/SKILL.md": readFileSync(skill, "utf8"),
			};
			switchCurrentTo(home, "A");
			const readOut = join(run, "a2.read.json");
			const a1 = await heldReal(run, "a1", cleanups);
			const a2 = await heldReal(run, "a2", cleanups, {
				env: {
					LAYER_READ: Object.keys(installed).join(","),
					LAYER_READ_OUT: readOut,
				},
			});
			expect((await a1.settle()).exitCode).toBe(0);
			for (const id of ["B", "C", "D"]) {
				makeLayerDir(home, id);
				switchCurrentTo(home, id);
			}
			// current D, previous C: the public registry keeps A out of the candidates.
			expect(publicIds(home)).toEqual(["A"]);
			expect(deletable(home, "C")).toEqual(["B"]);

			expect((await a2.settle()).exitCode).toBe(0);
			// The local holder read its own copy of A (OTTR-1466), never the live dir.
			expectRunLayerCopy(a2.env, aDir);
			// The holder read its skill and config bytes after the rotation, as installed.
			expect(JSON.parse(readFileSync(readOut, "utf8"))).toEqual(installed);
			expect(publicIds(home)).toEqual([]);
			expect(deletable(home, "C")).toEqual(["A", "B"]);
			expect(existsSync(skill)).toBe(true); // this test deletes no layer
		});
	}, 30_000);

	test("microVM settlements (done, busy, lost) release only their own lease and still revoke the token", async () => {
		await inLeaseHome(async (home, run, cleanups) => {
			makeLayerDir(home, "A");
			switchCurrentTo(home, "A");
			const holder = await heldFake(run, "holder", cleanups);
			const tokens = new VmTokens({ file: null });
			for (const answer of ["run", "busy", "lost"] as const) {
				const seen: string[] = [];
				const server = Bun.serve({
					port: 0,
					fetch: async (req) => {
						const body = (await req.json()) as WorkerRequest;
						seen.push(body.vm?.token ?? "");
						if (answer === "busy")
							return new Response("busy", {
								status: 503,
								headers: { "x-ottr-busy": "1" },
							});
						if (answer === "lost") return new Response("down", { status: 503 });
						return new Response(
							[
								JSON.stringify({
									[WORKER_DONE]: {
										exitCode: 0,
										stderrTail: "",
										host: "vm",
										vm: { head: "a".repeat(40), pushError: null, dirty: [] },
									},
								}),
								"",
							].join("\n"),
						);
					},
				});
				try {
					const handle = await startRun(
						vmLeaseOpts(run, answer, tokens, `http://127.0.0.1:${server.port}`),
					);
					expect(handle.layerId).toBe("A");
					const r = await handle.done;
					if (answer === "busy") expect(r.workerBusy).toBe(true);
					if (answer === "lost") expect(r.workerLost).toBe(true);
					if (answer === "run") expect(r.exitCode).toBe(0);
					expect(seen).toHaveLength(1);
					expect(tokens.check(seen[0])).toBeNull();
					expect(leased(home)).toEqual(["A"]);
				} finally {
					server.stop();
				}
			}
			await holder.settle();
			expect(leased(home)).toEqual([]);
		});
	});

	function vmLeaseOpts(
		run: string,
		name: string,
		tokens: VmTokens,
		url: string,
		over: Partial<Opts> = {},
	): Opts {
		mkdirSync(join(run, "sessions"), { recursive: true });
		return localOpts(run, name, {
			extensionPath: join(tmpdir(), "ext.ts"),
			model: "anthropic/claude-x",
			board: {
				url: "http://127.0.0.1:4747",
				token: "boot-token",
				project: "p",
				taskId: "P-1",
			},
			launcher: (() => {
				throw new Error("a microVM turn must never spawn locally");
			}) as RunLauncher,
			vm: {
				target: { urls: [url], token: "wtok" },
				tokens,
				grant: {
					project: "p",
					taskId: "P-1",
					branch: "ott/p-1-x",
					repoPath: "/workspace/p",
					worktree: "/workspace/p/.worktrees/P-1",
				},
				base: "sha-base",
				boardUrl: "http://ottr:8080",
				providers: ["anthropic"],
				hindsight: false,
			},
			...over,
		});
	}

	/** VmTokens that record each raw token startRun issues, so a test can check its revoke. */
	function spiedTokens(): { tokens: VmTokens; issued: string[] } {
		const tokens = new VmTokens({ file: null });
		const issued: string[] = [];
		const issue = tokens.issue.bind(tokens);
		tokens.issue = (grant) => {
			const raw = issue(grant);
			issued.push(raw);
			return raw;
		};
		return { tokens, issued };
	}

	test("a delta review dispatch carries the reviewed head on the vm spec", async () => {
		await inLeaseHome(async (home, run, cleanups) => {
			makeLayerDir(home, "A");
			switchCurrentTo(home, "A");
			const holder = await heldFake(run, "holder", cleanups);
			const tokens = new VmTokens({ file: null });
			const heads: (string | undefined)[] = [];
			const server = Bun.serve({
				port: 0,
				fetch: async (req) => {
					const body = (await req.json()) as WorkerRequest;
					heads.push(body.vm?.deltaHead);
					return new Response(
						[
							JSON.stringify({
								[WORKER_DONE]: {
									exitCode: 0,
									stderrTail: "",
									host: "vm",
									vm: { head: "a".repeat(40), pushError: null, dirty: [] },
								},
							}),
							"",
						].join("\n"),
					);
				},
			});
			try {
				const url = `http://127.0.0.1:${server.port}`;
				const handle = await startRun(
					vmLeaseOpts(run, "delta-head", tokens, url, {
						vm: {
							target: { urls: [url], token: "wtok" },
							tokens,
							grant: {
								project: "p",
								taskId: "P-1",
								branch: "ott/p-1-x",
								repoPath: "/workspace/p",
								worktree: "/workspace/p/.worktrees/P-1",
							},
							base: "sha-base",
							boardUrl: "http://ottr:8080",
							providers: ["anthropic"],
							hindsight: false,
							deltaHead: "b".repeat(40),
						},
					}),
				);
				const r = await handle.done;
				expect(r.exitCode).toBe(0);
				// The reviewed delta head rides the spec: the guest clone must sit at the
				// head the settled base names, never the pre-delta branch tip.
				expect(heads).toEqual(["b".repeat(40)]);
			} finally {
				server.stop();
			}
			await holder.settle();
			expect(leased(home)).toEqual([]);
		});
	});

	test("a lease acquisition failure stops a microVM dispatch before the request and revokes its token", async () => {
		await inLeaseHome(async (home, run) => {
			makeLayerDir(home, "A");
			switchCurrentTo(home, "A");
			// The lease lock dir is a regular file: the lease cannot be recorded.
			writeFileSync(join(home, ".alate", "leases"), "not a dir\n");
			const requests: string[] = [];
			const server = Bun.serve({
				port: 0,
				fetch: (req) => {
					requests.push(req.url);
					return new Response("down", { status: 503 });
				},
			});
			try {
				const { tokens, issued } = spiedTokens();
				await expect(
					startRun(
						vmLeaseOpts(
							run,
							"vm-acquire",
							tokens,
							`http://127.0.0.1:${server.port}`,
						),
					),
				).rejects.toThrow();
				expect(requests).toEqual([]);
				expect(issued).toHaveLength(1);
				expect(tokens.check(issued[0])).toBeNull();
				expect(leased(home)).toEqual([]);
			} finally {
				server.stop();
			}
		});
	});

	test("a microVM setup failure releases its lease and revokes its issued token", async () => {
		await inLeaseHome(async (home, run) => {
			makeLayerDir(home, "A");
			switchCurrentTo(home, "A");
			const { tokens, issued } = spiedTokens();
			await expect(
				startRun(
					vmLeaseOpts(run, "vm-invalid", tokens, "http://127.0.0.1:9", {
						config: join(run, "extra.yml"),
					}),
				),
			).rejects.toThrow(/config overlays not copied into the VM/);
			expect(issued).toHaveLength(1);
			expect(tokens.check(issued[0])).toBeNull();
			expect(leased(home)).toEqual([]);
		});
	});

	const UNEXPECTED_SPAWN = "unexpected spawn";
	const noSpawn: RunLauncher = () => {
		throw new Error(UNEXPECTED_SPAWN);
	};
	/** A regular file where a directory belongs: every confined overlay write under it fails. */
	const plantedDataFile = (run: string): string => {
		const file = join(run, "data-is-a-file");
		writeFileSync(file, "not a dir\n");
		return file;
	};
	const setupFailures: {
		name: string;
		arrange: (run: string) => {
			env?: Record<string, string>;
			over: Partial<Opts>;
		};
		error?: RegExp;
	}[] = [
		{
			name: "memory overlay write",
			arrange: (run) => ({
				env: { OTTR_DATA_DIR: plantedDataFile(run) },
				over: { memoryConfigPath: undefined, launcher: noSpawn },
			}),
		},
		{
			name: "plugin-skills overlay write",
			// A local run writes the board anchor (OTTR_SERVER_DATA_DIR), so the
			// planted regular file goes there (OTTR-1020 validation).
			arrange: (run) => ({
				env: { OTTR_SERVER_DATA_DIR: plantedDataFile(run) },
				over: { memoryConfigPath: null, launcher: noSpawn },
			}),
		},
		{
			name: "identity probe",
			arrange: () => ({
				over: {
					launcher: noSpawn,
					gitProbe: async () => {
						throw new Error("git probe failed");
					},
				},
			}),
			error: /git probe failed/,
		},
		{
			name: "synchronous local launch",
			arrange: () => ({
				over: {
					launcher: () => {
						throw new Error("spawn omp EACCES");
					},
				},
			}),
			error: /spawn omp EACCES/,
		},
		{
			name: "microVM overlay validation",
			arrange: (run) => ({
				over: vmLeaseOpts(
					run,
					"vm-invalid",
					new VmTokens({ file: null }),
					"http://127.0.0.1:9",
					{ config: join(run, "extra.yml") },
				),
			}),
			error: /config overlays not copied into the VM/,
		},
		{
			name: "worker list preparation",
			arrange: (run) => {
				const lists = join(run, "lists");
				// tools.json is a directory: the list read fails before the dispatch.
				mkdirSync(join(lists, ".ottr", "workers", "p", "tools.json"), {
					recursive: true,
				});
				return {
					env: { OTTR_WORKERS_HOME: lists },
					over: {
						launcher: noSpawn,
						worker: { urls: ["http://127.0.0.1:9"] },
						extensionPath: join(run, "ext.ts"),
						board: {
							url: "http://127.0.0.1:4747",
							token: "boot-token",
							project: "p",
							taskId: "P-1",
						},
					},
				};
			},
		},
	];

	for (const c of setupFailures)
		test(`a ${c.name} failure releases only the failed run's lease`, async () => {
			await inLeaseHome(async (home, run, cleanups) => {
				makeLayerDir(home, "A");
				switchCurrentTo(home, "A");
				const attempt = async (name: string): Promise<void> => {
					const { env = {}, over } = c.arrange(run);
					Object.assign(process.env, env);
					let err: unknown = null;
					try {
						await startRun(localOpts(run, name, over));
					} catch (e) {
						err = e;
					} finally {
						for (const k of Object.keys(env)) delete process.env[k];
					}
					expect(err).toBeInstanceOf(Error);
					expect((err as Error).message).not.toBe(UNEXPECTED_SPAWN);
					if (c.error) expect((err as Error).message).toMatch(c.error);
				};
				// Alone: the failed setup leaves no lease behind.
				await attempt("solo");
				expect(leased(home)).toEqual([]);
				// Beside a live holder of the same layer: the holder's lease survives.
				const holder = await heldFake(run, "holder", cleanups);
				expect(leased(home)).toEqual(["A"]);
				await attempt("beside");
				expect(leased(home)).toEqual(["A"]);
				await holder.settle();
				expect(leased(home)).toEqual([]);
			});
		});
});

describe("vmRunnerFromEnv", () => {
	test("unset or blank is null", () => {
		expect(vmRunnerFromEnv({})).toBeNull();
		expect(vmRunnerFromEnv({ OTTR_VM_RUNNER_URL: "  " })).toBeNull();
	});

	test("a url without the worker token fails closed; with it one url, no trailing slash", () => {
		expect(() =>
			vmRunnerFromEnv({ OTTR_VM_RUNNER_URL: "http://vm-runner:8787" }),
		).toThrow("OTTR_WORKER_TOKEN");
		expect(
			vmRunnerFromEnv({
				OTTR_VM_RUNNER_URL: " http://vm-runner:8787/ ",
				OTTR_WORKER_TOKEN: "t",
			}),
		).toEqual({ urls: ["http://vm-runner:8787"], token: "t" });
	});
});

describe("vmProviders", () => {
	test("active sign-ins, env API keys and the model's provider, deduplicated and sorted", () => {
		expect(
			vmProviders(
				"zai/glm-5",
				[
					{ provider: "openai-codex", active: true },
					{ provider: "anthropic", active: true },
					// A disabled sign-in has no credential the gateway could use.
					{ provider: "google", active: false },
				],
				{ OPENAI_API_KEY: "sk", ANTHROPIC_API_KEY: "" },
			),
		).toEqual(["anthropic", "openai", "openai-codex", "zai"]);
	});

	test("an unreadable store still routes the turn model's provider", () => {
		expect(vmProviders("anthropic/claude", null, {})).toEqual(["anthropic"]);
		// A model without a provider prefix adds nothing.
		expect(vmProviders("bare-model", null, {})).toEqual([]);
	});
});

describe("vmEnv", () => {
	const board = {
		url: "http://127.0.0.1:4747",
		token: "boot-token",
		project: "p",
		taskId: "P-1",
	};

	test("an allowlist: env.txt values and run flags pass, credentials and board-process names never", () => {
		const env = vmEnv({
			env: {
				FOO: "bar",
				OTTR_REVIEW: "1",
				OTTR_CARD_ENV_NOTE: CARD_ENV_NOTE,
				ANTHROPIC_API_KEY: "sk-ant",
				ANTHROPIC_OAUTH_TOKEN: "lent-oauth",
				ZAI_API_KEY: "zai-lent",
				OPENAI_API_KEY: "sk-oai",
				GH_TOKEN: "ghp",
				GITHUB_TOKEN: "ghp2",
				HINDSIGHT_API_TOKEN: "hs",
				OTTR_WORKER_TOKEN: "wt",
				SOME_NAME: "lent-elsewhere",
				PATH: "/board/bin",
			},
			secrets: ["lent-elsewhere"],
			sessionName: "Fix it",
			board,
			boardUrl: "http://ottr:8080",
			token: "vm-token",
			layerEnv: {
				HOME: "/root/.alate/layers/l1",
				PI_CODING_AGENT_DIR: "/root/.alate/layers/l1/.omp/agent",
			},
		});
		expect(env).toEqual({
			FOO: "bar",
			OTTR_REVIEW: "1",
			OTTR_CARD_ENV_NOTE: CARD_ENV_NOTE,
			OTTR_SESSION_NAME: "Fix it",
			OTTR_BOARD_URL: "http://ottr:8080",
			OTTR_BOARD_TOKEN: "vm-token",
			OTTR_PROJECT: "p",
			OTTR_TASK_ID: "P-1",
			HOME: "/root/.alate/layers/l1",
			PI_CODING_AGENT_DIR: "/root/.alate/layers/l1/.omp/agent",
		});
	});

	test("the board's GIT_CONFIG_GLOBAL pointer never rides to the guest", () => {
		// OTTR-693: the guest mounts no board-config; a pointer to a missing file would
		// make the turn's git skip the global scope and hide an identity the image ships.
		const env = vmEnv({
			env: { GIT_CONFIG_GLOBAL: "/etc/ottr/gitconfig", KEEP_ME: "1" },
			board,
			boardUrl: "http://ottr:8080",
			token: "vm-token",
			layerEnv: null,
		});
		expect(env).toEqual({
			KEEP_ME: "1",
			OTTR_BOARD_URL: "http://ottr:8080",
			OTTR_BOARD_TOKEN: "vm-token",
			OTTR_PROJECT: "p",
			OTTR_TASK_ID: "P-1",
		});
	});

	test("the card-env note rides to the guest; any other OTTR_ name stays out", () => {
		const env = vmEnv({
			env: { OTTR_CARD_ENV_NOTE: CARD_ENV_NOTE, OTTR_UNLISTED: "x" },
			board,
			boardUrl: "http://ottr:8080",
			token: "vm-token",
			layerEnv: null,
		});
		expect(env).toEqual({
			OTTR_CARD_ENV_NOTE: CARD_ENV_NOTE,
			OTTR_BOARD_URL: "http://ottr:8080",
			OTTR_BOARD_TOKEN: "vm-token",
			OTTR_PROJECT: "p",
			OTTR_TASK_ID: "P-1",
		});
	});

	test("stripBoard drops the board coordinates and the VM token", () => {
		const env = vmEnv({
			env: { OTTR_RETRO: "1" },
			board,
			stripBoard: true,
			boardUrl: "http://ottr:8080",
			token: "vm-token",
			layerEnv: null,
		});
		expect(env).toEqual({ OTTR_RETRO: "1" });
	});
});

describe("classify microVM dirty tree", () => {
	const ready = (vmDirty: string[] | null) =>
		classify({
			kind: "work",
			result: result({ outcome: outcome() }),
			git: git({ clean: false }),
			target: null,
			previousError: null,
			vmDirty,
		});

	test("a ready report over a dirty VM tree parks and names the first 20 files", () => {
		const files = Array.from({ length: 23 }, (_, i) => `?? f${i}.txt`);
		const next = ready(files);
		expect(next.state).toBe("needs_you");
		expect(next.needsReason).toContain("?? f0.txt, ?? f1.txt");
		expect(next.needsReason).toContain("?? f19.txt");
		expect(next.needsReason).not.toContain("?? f20.txt");
		expect(next.needsReason).toContain("(+3 more)");
	});

	test("a VM that could not report its tree says so", () => {
		const next = ready(null);
		expect(next.state).toBe("needs_you");
		expect(next.needsReason).toContain("could not report");
	});

	test("a classic run keeps today's reason", () => {
		const next = classify({
			kind: "work",
			result: result({ outcome: outcome() }),
			git: git({ clean: false }),
			target: null,
			previousError: null,
		});
		expect(next.needsReason).toBe(
			"Reported ready, but git shows 1 commit(s) ahead of the base and uncommitted changes.",
		);
	});
});

describe("startRun microVM dispatch", () => {
	const grant = {
		project: "p",
		taskId: "P-1",
		branch: "ott/p-1-x",
		repoPath: "/workspace/p",
		worktree: "/workspace/p/.worktrees/P-1",
	};
	const vmOut: VmOutcome = {
		head: "a".repeat(40),
		pushError: null,
		dirty: [],
	};

	/** A fake vm-runner: records each /run body and the token's grant at dispatch time. */
	function fakeRunner(tokens: VmTokens, answer: "run" | "busy" | "plain503") {
		const seen: { body: WorkerRequest; grantAtDispatch: unknown }[] = [];
		const server = Bun.serve({
			port: 0,
			fetch: async (req) => {
				const body = (await req.json()) as WorkerRequest;
				seen.push({ body, grantAtDispatch: tokens.check(body.vm?.token) });
				if (answer === "busy")
					return new Response("busy", {
						status: 503,
						headers: { "x-ottr-busy": "1" },
					});
				if (answer === "plain503") return new Response("down", { status: 503 });
				return new Response(
					[
						JSON.stringify({ type: "session", id: "sess-vm" }),
						JSON.stringify({ type: "agent_end", isTerminal: true }),
						JSON.stringify({
							[WORKER_DONE]: {
								exitCode: 0,
								stderrTail: "",
								host: "vm",
								vm: vmOut,
							},
						}),
						"",
					].join("\n"),
				);
			},
		});
		return { server, seen, url: `http://127.0.0.1:${server.port}` };
	}

	function vmOpts(dir: string, tokens: VmTokens, url: string) {
		const sessionDir = join(dir, "sessions");
		mkdirSync(sessionDir, { recursive: true });
		writeFileSync(join(sessionDir, "1_sess-old.jsonl"), "{}\n");
		writeFileSync(join(sessionDir, "2_other.jsonl"), "{}\n");
		return {
			cwd: dir,
			prompt: "do it",
			sessionDir,
			// Outside the copied-in data dir, like the image-baked tracker extension
			// the guest reads at the same path: only /data/<project> overlays ride copyIn.
			extensionPath: join(tmpdir(), "ext.ts"),
			resumeId: "sess-old",
			images: [join(dir, "img.png")],
			model: "anthropic/claude-x",
			logPath: join(dir, "run.log"),
			dataRoot: dir,
			memoryConfigPath: join(dir, "omp-memory.yml"),
			board: {
				url: "http://127.0.0.1:4747",
				token: "boot-token",
				project: "p",
				taskId: "P-1",
			},
			env: { FOO: "bar", ANTHROPIC_OAUTH_TOKEN: "lent-tok" },
			secrets: ["lent-tok"],
			launcher: (() => {
				throw new Error("a microVM turn must never spawn locally");
			}) as RunLauncher,
			vm: {
				target: { urls: [url], token: "wtok" },
				tokens,
				grant,
				base: "sha-base",
				boardUrl: "http://ottr:8080",
				providers: ["anthropic"],
				hindsight: false,
			},
		};
	}

	test("the VM gets its own token, never the boot token or a lent or board credential; the token dies at settle", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-vm-"));
		const tokens = new VmTokens({ file: null });
		const { server, seen, url } = fakeRunner(tokens, "run");
		const saved = process.env.ANTHROPIC_API_KEY;
		process.env.ANTHROPIC_API_KEY = "sk-board-key";
		try {
			const run = await startRun(vmOpts(dir, tokens, url));
			expect(run.url).toBe(url);
			const r = await run.done;
			expect(await run.accepted).toBe(true);
			expect(r.exitCode).toBe(0);
			expect(r.vm).toEqual(vmOut);
			expect(r.workerBusy).toBeUndefined();
			const { body, grantAtDispatch } = seen[0]!;
			const token = body.vm!.token;
			// Live while the VM ran, revoked once the run settled.
			expect(grantAtDispatch).toEqual({ ...grant, base: "sha-base" });
			expect(tokens.check(token)).toBeNull();
			expect(body.env.OTTR_BOARD_TOKEN).toBe(token);
			expect(body.env.FOO).toBe("bar");
			const values = Object.values(body.env);
			for (const leaked of ["boot-token", "lent-tok", "sk-board-key"])
				expect(values).not.toContain(leaked);
			expect(
				Object.keys(body.env).filter((k) =>
					/^(ANTHROPIC|OPENAI|GH|HINDSIGHT)_/.test(k),
				),
			).toEqual([]);
			expect(body.vm).toMatchObject({
				project: "p",
				taskId: "P-1",
				branch: "ott/p-1-x",
				base: "sha-base",
				boardUrl: "http://ottr:8080",
				providers: ["anthropic"],
				hindsight: false,
				copyOut: [join(dir, "sessions")],
			});
			// Only the resumed session's file, the turn's images and the two
			// --config overlays (memory, plugin skills) go in.
			const copyIn = body.vm!.copyIn as string[];
			expect(copyIn.slice(0, 3)).toEqual([
				join(dir, "sessions", "1_sess-old.jsonl"),
				join(dir, "img.png"),
				join(dir, "omp-memory.yml"),
			]);
			const overlay = copyIn[3]!;
			expect(overlay).toMatch(/omp-plugin-skills-.*\.yml$/);
			expect(dirname(overlay)).toBe(dir);
			// Every --config overlay under the data dir is copied in (OTTR-887: the
			// plugin-skills overlay rode the argv but not copyIn); the extension's own
			// run.yml and no-discovery.yml live in the guest image instead.
			for (let i = 0; i < body.argv.length; i++)
				if (body.argv[i] === "--config" && dirname(body.argv[i + 1]!) === dir)
					expect(copyIn).toContain(body.argv[i + 1]!);
			// OTTR-982: the no-fetch overlay is the board's own runs only; a VM run
			// keeps URL reads.
			expect(body.argv).not.toContain(NO_FETCH_CONFIG);
			// The raw VM token never reaches the task log.
			expect(readFileSync(join(dir, "run.log"), "utf8")).not.toContain(token);
		} finally {
			if (saved === undefined) delete process.env.ANTHROPIC_API_KEY;
			else process.env.ANTHROPIC_API_KEY = saved;
			server.stop(true);
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("the /run dispatch carries the board home's trusted lists on vm.lists", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-vm-dispatch-"));
		const tokens = new VmTokens({ file: null });
		const { server, seen, url } = fakeRunner(tokens, "run");
		const home = mkdtempSync(join(tmpdir(), "ottr-dispatch-home-"));
		const proj = join(home, ".ottr", "workers", "p");
		mkdirSync(proj, { recursive: true });
		writeFileSync(
			join(proj, "tools.json"),
			'[{"name":"t","url":"https://t.test/t.tar.gz","sha256":"s"}]',
		);
		writeFileSync(join(proj, "apt.txt"), "jq\n");
		const all = join(home, ".ottr", "workers", "_all");
		mkdirSync(all, { recursive: true });
		writeFileSync(
			join(all, "requirements.txt"),
			`q==2 --hash=sha256:${"b".repeat(64)}\n`,
		);
		const saved = process.env.OTTR_WORKERS_HOME;
		try {
			process.env.OTTR_WORKERS_HOME = home;
			const run = await startRun(vmOpts(dir, tokens, url));
			expect(run.url).toBe(url);
			const r = await run.done;
			expect(r.exitCode).toBe(0);
			// The list texts ride the spec exactly as the home holds them; the
			// project's apt list rides, the fleet apt list does not exist.
			expect(seen[0]!.body.vm!.lists).toEqual({
				tools: '[{"name":"t","url":"https://t.test/t.tar.gz","sha256":"s"}]',
				apt: "jq\n",
				requirementsAll: `q==2 --hash=sha256:${"b".repeat(64)}\n`,
			});
		} finally {
			if (saved === undefined) delete process.env.OTTR_WORKERS_HOME;
			else process.env.OTTR_WORKERS_HOME = saved;
			server.stop(true);
			rmSync(dir, { recursive: true, force: true });
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("the /run dispatch carries vm.cloneFiles on the spec; absent stays absent", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-vm-clone-"));
		const tokens = new VmTokens({ file: null });
		const { server, seen, url } = fakeRunner(tokens, "run");
		const cloneFiles = [
			{
				path: "/workspace/p/.worktrees/P-1/code-scan-alerts.md",
				text: "alert list",
			},
		];
		try {
			const opts = vmOpts(dir, tokens, url);
			const run = await startRun({
				...opts,
				vm: { ...opts.vm!, cloneFiles },
			});
			expect(run.url).toBe(url);
			const r = await run.done;
			expect(r.exitCode).toBe(0);
			// The board-written card files ride the spec verbatim.
			expect(seen[0]!.body.vm!.cloneFiles).toEqual(cloneFiles);
			// A dispatch without card files sends no list, never an empty array.
			await (await startRun(vmOpts(dir, tokens, url))).done;
			expect(seen[1]!.body.vm!.cloneFiles).toBeUndefined();
		} finally {
			server.stop(true);
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("VM requests exclude inherited, project and secondary production URLs", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-vm-database-"));
		const tokens = new VmTokens({ file: null });
		const { server, seen, url } = fakeRunner(tokens, "run");
		const saved = process.env.OTTR_DATABASE_URL;
		process.env.OTTR_DATABASE_URL = crypto.randomUUID();
		try {
			for (const supplied of [false, true]) {
				const opts = vmOpts(dir, tokens, url);
				await (
					await startRun({
						...opts,
						env: {
							...opts.env,
							...(supplied ? { OTTR_DATABASE_URL: crypto.randomUUID() } : {}),
						},
						githubReadEnv: { OTTR_DATABASE_URL: crypto.randomUUID() },
					})
				).done;
				const body = seen.at(-1)!.body;
				expect(body.env).not.toHaveProperty("OTTR_DATABASE_URL");
				expect(body.githubReadEnv).not.toHaveProperty("OTTR_DATABASE_URL");
			}
		} finally {
			if (saved === undefined) delete process.env.OTTR_DATABASE_URL;
			else process.env.OTTR_DATABASE_URL = saved;
			server.stop(true);
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("service quota credentials never reach primary or secondary microVM request environments", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-vm-quota-"));
		const tokens = new VmTokens({ file: null });
		const { server, seen, url } = fakeRunner(tokens, "run");
		const saved = process.env.PIXELLAB_API_TOKEN;
		const ambient = crypto.randomUUID();
		process.env.PIXELLAB_API_TOKEN = ambient;
		try {
			for (const supplied of [false, true]) {
				const primary = crypto.randomUUID();
				const secondary = crypto.randomUUID();
				const ordinary = crypto.randomUUID();
				const readToken = crypto.randomUUID();
				const opts = vmOpts(dir, tokens, url);
				const githubReadEnv = {
					PIXELLAB_API_TOKEN: secondary,
					GH_HOST: "github.com",
					GH_TOKEN: readToken,
				};
				await (
					await startRun({
						...opts,
						env: {
							...opts.env,
							KEEP_ME: ordinary,
							...(supplied ? { PIXELLAB_API_TOKEN: primary } : {}),
						},
						githubReadEnv,
					})
				).done;
				expect(seen).toHaveLength(supplied ? 2 : 1);
				const body = seen.at(-1)!.body;
				expect(body.env).not.toHaveProperty("PIXELLAB_API_TOKEN");
				expect(body.env.KEEP_ME).toBe(ordinary);
				expect(body.githubReadEnv).toEqual({
					GH_HOST: "github.com",
					GH_TOKEN: readToken,
				});
				for (const secret of [ambient, primary, secondary])
					expect(JSON.stringify(body)).not.toContain(secret);
				expect(githubReadEnv.PIXELLAB_API_TOKEN).toBe(secondary);
			}
		} finally {
			if (saved === undefined) delete process.env.PIXELLAB_API_TOKEN;
			else process.env.PIXELLAB_API_TOKEN = saved;
			server.stop(true);
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a busy runner settles workerBusy, not a lost worker, and the token is revoked", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-vm-busy-"));
		const tokens = new VmTokens({ file: null });
		const { server, seen, url } = fakeRunner(tokens, "busy");
		try {
			const run = await startRun(vmOpts(dir, tokens, url));
			expect(await run.accepted).toBe(false);
			const r = await run.done;
			expect(r.workerBusy).toBe(true);
			expect(r.workerLost).toBeUndefined();
			expect(r.exitCode).toBeNull();
			expect(tokens.check(seen[0]!.body.vm!.token)).toBeNull();
		} finally {
			server.stop(true);
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("the memory overlay of a VM turn lives in the project's data dir, which vm-runner copies in", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-vm-mem-"));
		const tokens = new VmTokens({ file: null });
		const { server, seen, url } = fakeRunner(tokens, "run");
		try {
			const { memoryConfigPath: _omit, ...opts } = vmOpts(dir, tokens, url);
			await (await startRun(opts)).done;
			const overlay = join(dir, "omp-memory.yml");
			const { body } = seen[0]!;
			expect(existsSync(overlay)).toBe(true);
			expect(body.vm!.copyIn).toContain(overlay);
			const at = body.argv.lastIndexOf("--config");
			expect(body.argv[at + 1]).toBe(overlay);
		} finally {
			server.stop(true);
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a 503 without the busy header is a lost dispatch", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-vm-503-"));
		const tokens = new VmTokens({ file: null });
		const { server, url } = fakeRunner(tokens, "plain503");
		try {
			const r = await (await startRun(vmOpts(dir, tokens, url))).done;
			expect(r.workerLost).toBe(true);
			expect(r.workerBusy).toBeUndefined();
		} finally {
			server.stop(true);
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("the default commit identity does not ride the VM env; an explicit identity does", async () => {
		// The guest seeds the clone's own git config (src/vmGuest.ts), so the automatic
		// Ottr default must stay out of the dispatch; the Settings identity is opt-in.
		const dir = mkdtempSync(join(tmpdir(), "ottr-vm-ident-"));
		const tokens = new VmTokens({ file: null });
		const { server, seen, url } = fakeRunner(tokens, "run");
		try {
			const { memoryConfigPath: _omit, ...opts } = vmOpts(dir, tokens, url);
			await (await startRun(opts)).done;
			const env = seen[0]!.body.env ?? {};
			expect(env.GIT_AUTHOR_NAME).toBeUndefined();
			expect(env.GIT_COMMITTER_EMAIL).toBeUndefined();

			seen.length = 0;
			await (
				await startRun({
					...opts,
					commitIdentity: { name: "Acme", email: "ci@acme.dev" },
				})
			).done;
			const custom = seen[0]!.body.env ?? {};
			expect(custom.GIT_AUTHOR_NAME).toBe("Acme");
			expect(custom.GIT_AUTHOR_EMAIL).toBe("ci@acme.dev");
			expect(custom.GIT_COMMITTER_NAME).toBe("Acme");
			expect(custom.GIT_COMMITTER_EMAIL).toBe("ci@acme.dev");
		} finally {
			server.stop(true);
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("startRun commit identity env", () => {
	function localLauncher(seen: Parameters<RunLauncher>[2][]): RunLauncher {
		return (_c, _a, options) => {
			seen.push(options);
			const fake = new FakeOmp();
			queueMicrotask(() => fake.emit("close", 0));
			return fake as unknown as ChildProcess;
		};
	}

	const IDENT_VARS = [
		"GIT_AUTHOR_NAME",
		"GIT_AUTHOR_EMAIL",
		"GIT_COMMITTER_NAME",
		"GIT_COMMITTER_EMAIL",
	] as const;

	test("an unset identity applies the Ottr default for every field the probe leaves empty", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-ident-default-"));
		const savedGlobal = process.env.GIT_CONFIG_GLOBAL;
		process.env.GIT_CONFIG_GLOBAL = "/etc/ottr/gitconfig";
		try {
			const seen: Parameters<RunLauncher>[2][] = [];
			const probes: IdentProbeEnv[] = [];
			const handle = await startRun({
				cwd: dir,
				prompt: "do the thing",
				sessionDir: join(dir, "sessions"),
				extensionPath: null,
				resumeId: null,
				logPath: join(dir, "run.log"),
				dataRoot: dir,
				launcher: localLauncher(seen),
				gitProbe: async (o) => {
					probes.push(o);
					return { name: false, email: false };
				},
			});
			await handle.done;
			expect(seen[0]!.env).toMatchObject({
				GIT_AUTHOR_NAME: "Ottr",
				GIT_AUTHOR_EMAIL: "ottr@localhost",
				GIT_COMMITTER_NAME: "Ottr",
				GIT_COMMITTER_EMAIL: "ottr@localhost",
			});
			// A local turn keeps the board's pinned global: the probe must read what the
			// turn's git reads, so the pinned identity never gets replaced by the env.
			expect(probes[0]).toMatchObject({
				cwd: dir,
				gitConfigGlobal: "/etc/ottr/gitconfig",
			});
			expect(seen[0]?.env?.GIT_CONFIG_GLOBAL ?? "").toBe("/etc/ottr/gitconfig");
		} finally {
			if (savedGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
			else process.env.GIT_CONFIG_GLOBAL = savedGlobal;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a fully configured git identity injects nothing", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-ident-set-"));
		// A turn env may carry ident vars of its own (the board's default identity rides
		// the resumed turn's env); "injects nothing" must decide on startRun's own effect,
		// so the ambient names sit out for the run.
		const saved = IDENT_VARS.map((k) => [k, process.env[k]] as const);
		for (const k of IDENT_VARS) delete process.env[k];
		try {
			const seen: Parameters<RunLauncher>[2][] = [];
			const handle = await startRun({
				cwd: dir,
				prompt: "do the thing",
				sessionDir: join(dir, "sessions"),
				extensionPath: null,
				resumeId: null,
				logPath: join(dir, "run.log"),
				dataRoot: dir,
				launcher: localLauncher(seen),
				gitProbe: async () => ({ name: true, email: true }),
			});
			await handle.done;
			for (const k of IDENT_VARS) expect(seen[0]!.env).not.toHaveProperty(k);
		} finally {
			for (const [k, v] of saved) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			}
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("an explicit Settings identity wins over the Ottr default", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-ident-custom-"));
		try {
			const seen: Parameters<RunLauncher>[2][] = [];
			const handle = await startRun({
				cwd: dir,
				prompt: "do the thing",
				sessionDir: join(dir, "sessions"),
				extensionPath: null,
				resumeId: null,
				logPath: join(dir, "run.log"),
				dataRoot: dir,
				launcher: localLauncher(seen),
				gitProbe: async () => ({ name: false, email: false }),
				commitIdentity: { name: "Acme", email: "ci@acme.dev" },
			});
			await handle.done;
			expect(seen[0]!.env).toMatchObject({
				GIT_AUTHOR_NAME: "Acme",
				GIT_AUTHOR_EMAIL: "ci@acme.dev",
				GIT_COMMITTER_NAME: "Acme",
				GIT_COMMITTER_EMAIL: "ci@acme.dev",
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("startRun awaits the git probe: a pending probe delays the spawn, not the caller", async () => {
		// OTTR-807: the probe spawns git off the event loop, so an unresolved probe must
		// leave startRun's caller free (nothing spawned yet), and the awaited answer must
		// still shape the child's env once it lands.
		const dir = mkdtempSync(join(tmpdir(), "ottr-ident-await-"));
		try {
			const seen: Parameters<RunLauncher>[2][] = [];
			const order: string[] = [];
			const { resolve, promise } = Promise.withResolvers<{
				name: boolean;
				email: boolean;
			}>();
			// Deliberately not awaited yet: the point is that startRun's caller stays
			// free while the probe is still pending.
			const pending = startRun({
				cwd: dir,
				prompt: "do the thing",
				sessionDir: join(dir, "sessions"),
				extensionPath: null,
				resumeId: null,
				logPath: join(dir, "run.log"),
				dataRoot: dir,
				launcher: localLauncher(seen),
				gitProbe: async () => {
					order.push("probe-called");
					return promise;
				},
			});
			// startRun called the probe and suspended before the first spawn: this code
			// runs while the probe is still pending, and no child exists yet.
			expect(order).toEqual(["probe-called"]);
			expect(seen).toEqual([]);
			resolve({ name: false, email: false });
			const handle = await pending;
			await handle.done;
			expect(seen).toHaveLength(1);
			// The awaited probe's answer shaped the env: the Ottr defaults ride the child.
			expect(seen[0]!.env).toMatchObject({
				GIT_AUTHOR_NAME: "Ottr",
				GIT_AUTHOR_EMAIL: "ottr@localhost",
				GIT_COMMITTER_NAME: "Ottr",
				GIT_COMMITTER_EMAIL: "ottr@localhost",
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a worker dispatch POSTs the default identity to the worker", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-ident-worker-"));
		// A compiled omp stand-in that echoes the ident vars it received, so the
		// board's run.log proves what the worker env carried.
		const identOmp = compiledFakeOmp(
			"ottr-ident-omp-",
			"fake-omp-ident.exe",
			[
				`for (const k of ${JSON.stringify([...IDENT_VARS, "GIT_CONFIG_GLOBAL"])})`,
				'\tprocess.stdout.write("IDENT " + k + "=" + String(process.env[k]) + "\\n");',
				'process.stdout.write(JSON.stringify({ type: "session", id: "sess-ident" }) + "\\n");',
				'process.stdout.write(JSON.stringify({ type: "agent_end", isTerminal: true }) + "\\n");',
				"process.exit(0);",
			].join("\n"),
		);
		const server = serveWorker({ port: 0, ompPath: identOmp, token: "tok" });
		const savedGlobal = process.env.GIT_CONFIG_GLOBAL;
		process.env.GIT_CONFIG_GLOBAL = "/etc/ottr/gitconfig";
		try {
			const probes: IdentProbeEnv[] = [];
			const logPath = join(dir, "run.log");
			const { done } = await startRun({
				cwd: dir,
				prompt: "do it",
				sessionDir: join(dir, "sessions"),
				extensionPath: join(dir, "ext.ts"),
				resumeId: null,
				logPath,
				dataRoot: dir,
				worker: { urls: [`http://127.0.0.1:${server.port}`], token: "tok" },
				gitProbe: async (o) => {
					probes.push(o);
					return { name: false, email: false };
				},
			});
			const r = await done;
			expect(r.exitCode).toBe(0);
			// The worker probe must mirror the worker's git: no pointer, because the
			// dispatch strips GIT_CONFIG_GLOBAL (the worker mounts no board-config).
			expect(probes[0]).toMatchObject({ cwd: dir, gitConfigGlobal: null });
			const log = readFileSync(logPath, "utf8");
			expect(log).toContain("IDENT GIT_AUTHOR_NAME=Ottr");
			expect(log).toContain("IDENT GIT_AUTHOR_EMAIL=ottr@localhost");
			expect(log).toContain("IDENT GIT_COMMITTER_NAME=Ottr");
			expect(log).toContain("IDENT GIT_COMMITTER_EMAIL=ottr@localhost");
			// The board's pinned pointer never reaches the worker's git: it would hide
			// the shared home's ~/.gitconfig (the CMIS-1 failure).
			expect(log).toContain("IDENT GIT_CONFIG_GLOBAL=undefined");
		} finally {
			if (savedGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
			else process.env.GIT_CONFIG_GLOBAL = savedGlobal;
			server.stop(true);
			rmSync(dir, { recursive: true, force: true });
		}
	}, 30_000);
});

test("withoutGitAuth strips the repo-relocating vars and keeps git auth (OTTR-1162)", () => {
	const env = withoutGitAuth({
		GIT_DIR: "/workspace/ottr/.git",
		GIT_WORK_TREE: "/workspace/ottr",
		GIT_COMMON_DIR: "/workspace/ottr/.git",
		GH_TOKEN: "ghp_aaaaaaaaaaaaaaaaaaaa",
	});
	expect(env.GIT_DIR).toBeUndefined();
	expect(env.GIT_WORK_TREE).toBeUndefined();
	expect(env.GIT_COMMON_DIR).toBeUndefined();
	// GH_TOKEN is not in the stripped set: a merge turn keeps it for its push.
	expect(env.GH_TOKEN).toBe("ghp_aaaaaaaaaaaaaaaaaaaa");
});

describe("createRunSink stream line cap", () => {
	test.each([true, false])(
		"a run whose closing event is too long keeps its answer only when it really ended (isTerminal %p)",
		(isTerminal) => {
			const dir = mkdtempSync(join(tmpdir(), "ottr-sink-end-"));
			try {
				const sink = createRunSink({
					logPath: join(dir, "run.log"),
					dataRoot: dir,
				});
				const answer = {
					role: "assistant",
					content: [{ type: "text", text: "the verdict" }],
				};
				const closing = `${JSON.stringify({
					type: "agent_end",
					messages: [
						{ role: "toolResult", content: "a".repeat(MAX_STREAM_LINE_CHARS) },
						answer,
					],
					isTerminal,
					yielded: true,
				})}\n`;
				sink.stdout(
					`${JSON.stringify({ type: "message_end", message: answer })}\n`,
				);
				for (let at = 0; at < closing.length; at += 65_536)
					sink.stdout(closing.slice(at, at + 65_536));
				const r = sink.result({
					exitCode: 0,
					killed: false,
					stderrTail: "",
					dispatch: "local, argv 6, cwd d, pid 1, 2s",
				});
				expect(r.sawTerminalEnd).toBe(isTerminal);
				expect(r.finalText).toBe(isTerminal ? "the verdict" : "");
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		},
	);

	test("a newline-free stdout chunk over the cap logs the notice instead of buffering, and the next event still lands", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-sink-cap-"));
		try {
			const sink = createRunSink({
				logPath: join(dir, "run.log"),
				dataRoot: dir,
			});
			sink.stdout("a".repeat(MAX_STREAM_LINE_CHARS + 1024));
			// The dropped line must end with its own newline before the next line: the
			// reader skips everything up to that newline as the dropped remainder.
			sink.stdout("\n");
			sink.stdout('{"type":"session","id":"cap-sess"}\n');
			await sink.drain();
			sink.flush();
			const logText = readFileSync(join(dir, "run.log"), "utf8");
			expect(logText).toContain(`${lineDropNotice()}\n`);
			expect(logText).not.toContain("aaaa");
			expect(sink.state.sessionId).toBe("cap-sess");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("appendGitPins", () => {
	test("writes the gc pins at count 0 on a clean env", () => {
		const env: Record<string, string | undefined> = {};
		appendGitPins(env);
		expect(env.GIT_CONFIG_COUNT).toBe("2");
		expect(env.GIT_CONFIG_KEY_0).toBe("gc.auto");
		expect(env.GIT_CONFIG_VALUE_0).toBe("0");
		expect(env.GIT_CONFIG_KEY_1).toBe("maintenance.auto");
		expect(env.GIT_CONFIG_VALUE_1).toBe("false");
	});

	test("appends after pairs the base already carries", () => {
		const env: Record<string, string | undefined> = {
			GIT_CONFIG_COUNT: "2",
			GIT_CONFIG_KEY_0: "credential.helper",
			GIT_CONFIG_VALUE_0: "",
			GIT_CONFIG_KEY_1: "credential.https://github.com.helper",
			GIT_CONFIG_VALUE_1: "!f() { :; }; f",
		};
		appendGitPins(env);
		expect(env.GIT_CONFIG_COUNT).toBe("4");
		expect(env.GIT_CONFIG_KEY_0).toBe("credential.helper");
		expect(env.GIT_CONFIG_KEY_2).toBe("gc.auto");
		expect(env.GIT_CONFIG_KEY_3).toBe("maintenance.auto");
	});

	test("a malformed count starts at 0", () => {
		const env: Record<string, string | undefined> = {
			GIT_CONFIG_COUNT: "junk",
		};
		appendGitPins(env);
		expect(env.GIT_CONFIG_COUNT).toBe("2");
		expect(env.GIT_CONFIG_KEY_0).toBe("gc.auto");
		expect(env.GIT_CONFIG_VALUE_0).toBe("0");
	});
});

describe("startRun local dispatch carries the gc pins", () => {
	// OTTR-1215 regression: a local run is a root session (merge, release, review
	// turns) whose own git runs without the board's -c pins. Auto gc or maintenance
	// there deletes a worktree admin entry through a symlink a worker turn planted
	// in its project's .git, unlinking the link's target as root — in the incident
	// shape, /dev/null itself. The pins must ride the spawn env.
	test("the spawned session env pins gc.auto and maintenance.auto", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-gcpins-"));
		try {
			const captured: Array<Record<string, string | undefined>> = [];
			const fake = new FakeOmp(4242);
			const launcher: RunLauncher = (_c, _a, options) => {
				captured.push(
					(options.env ?? {}) as Record<string, string | undefined>,
				);
				queueMicrotask(() => fake.emit("close", 0));
				return fake as unknown as ChildProcess;
			};
			await startRun({
				cwd: dir,
				prompt: "check the work",
				sessionDir: dir,
				extensionPath: "/unused.ts",
				resumeId: null,
				logPath: join(dir, "run.log"),
				dataRoot: dir,
				launcher,
			});
			const env = captured[0];
			expect(env).toBeDefined();
			expect(env?.GIT_CONFIG_COUNT).toBe("2");
			expect(env?.GIT_CONFIG_KEY_0).toBe("gc.auto");
			expect(env?.GIT_CONFIG_VALUE_0).toBe("0");
			expect(env?.GIT_CONFIG_KEY_1).toBe("maintenance.auto");
			expect(env?.GIT_CONFIG_VALUE_1).toBe("false");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

// OTTR-1466 (docs/specs/turn-layer-integrity.md): a local board-side run gets a
// private per-run copy of its pinned layer, so a run-side write into ~/.agents
// or a skill install never changes the live layer.
describe("local runs pin a private layer copy", () => {
	const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
	const rootTest = isRoot ? test : test.skip;

	function baseOpts(dir: string, logPath: string) {
		return {
			cwd: dir,
			prompt: "do it",
			sessionDir: join(dir, "sessions"),
			extensionPath: join(dir, "ext.ts"),
			resumeId: null,
			logPath,
			dataRoot: dir,
		};
	}

	/** One installed layer fixture: content, a shared-state link, the record. */
	function layerFixture(board: string): string {
		const layer = join(board, ".alate", "layers", "e0cc40d6c430-1");
		mkdirSync(join(layer, ".agents", "skills", "keep"), { recursive: true });
		writeFileSync(
			join(layer, ".agents", "skills", "keep", "SKILL.md"),
			"# k\n",
		);
		mkdirSync(join(layer, ".omp", "agent"), { recursive: true });
		writeFileSync(join(layer, ".omp", "agent", "config.yml"), "{}\n");
		symlinkSync(join(board, ".cache"), join(layer, ".cache"));
		mkdirSync(join(layer, ".alate"), { recursive: true });
		writeFileSync(join(layer, ".alate", "installed.json"), "{}\n");
		mkdirSync(join(board, ".cache"), { recursive: true });
		symlinkSync("layers/e0cc40d6c430-1", join(board, ".alate", "current"));
		return layer;
	}

	test("the spawned local env's HOME is a private copy, never the live layer", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-layercopy-"));
		const board = join(dir, "board-home");
		mkdirSync(board, { recursive: true });
		const layer = layerFixture(board);
		const saved = process.env.OTTR_BOARD_OMP_HOME;
		process.env.OTTR_BOARD_OMP_HOME = board;
		try {
			const captured: Array<Record<string, string | undefined>> = [];
			const fake = new FakeOmp(4243);
			const launcher: RunLauncher = (_c, _a, options) => {
				captured.push(
					(options.env ?? {}) as Record<string, string | undefined>,
				);
				return fake as unknown as ChildProcess;
			};
			const run = await startRun({
				...baseOpts(dir, join(dir, "run.log")),
				launcher,
			});
			const env = captured[0];
			expect(env).toBeDefined();
			// The live layer directory itself is never handed out.
			expect(env?.HOME).not.toBe(layer);
			// The run home is the private per-run copy inside the run scratch.
			expect(env?.HOME).toContain("layer-home");
			expect(dirname(env?.HOME ?? "")).toContain("ottr-run-");
			expect(env?.PI_CODING_AGENT_DIR).toBe(
				join(env?.HOME ?? "", ".omp", "agent"),
			);
			// The copy carries the layer content and keeps links as links.
			expect(
				existsSync(
					join(env?.HOME ?? "", ".agents", "skills", "keep", "SKILL.md"),
				),
			).toBe(true);
			expect(
				existsSync(join(env?.HOME ?? "", ".omp", "agent", "config.yml")),
			).toBe(true);
			expect(lstatSync(join(env?.HOME ?? "", ".cache")).isSymbolicLink()).toBe(
				true,
			);
			// The copy is closed to its owner (0700), like the worker copies.
			expect(statSync(env?.HOME ?? "").mode & 0o077).toBe(0);
			// A run-side write lands in the copy; the live layer stays unchanged.
			mkdirSync(join(env?.HOME ?? "", ".agents", "skills", "planted"), {
				recursive: true,
			});
			expect(existsSync(join(layer, ".agents", "skills", "planted"))).toBe(
				false,
			);
			// The copy dies with the run.
			fake.emit("close", 0);
			await run.done;
			expect(existsSync(env?.HOME ?? "")).toBe(false);
		} finally {
			if (saved === undefined) delete process.env.OTTR_BOARD_OMP_HOME;
			else process.env.OTTR_BOARD_OMP_HOME = saved;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("an unpinned board home keeps the flat home", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-layercopy-flat-"));
		const board = join(dir, "board-home");
		mkdirSync(board, { recursive: true });
		const saved = process.env.OTTR_BOARD_OMP_HOME;
		process.env.OTTR_BOARD_OMP_HOME = board;
		try {
			const captured: Array<Record<string, string | undefined>> = [];
			const fake = new FakeOmp(4244);
			const launcher: RunLauncher = (_c, _a, options) => {
				captured.push(
					(options.env ?? {}) as Record<string, string | undefined>,
				);
				queueMicrotask(() => fake.emit("close", 0));
				return fake as unknown as ChildProcess;
			};
			await startRun({ ...baseOpts(dir, join(dir, "run.log")), launcher });
			const env = captured[0];
			expect(env?.HOME).toBe(board);
		} finally {
			if (saved === undefined) delete process.env.OTTR_BOARD_OMP_HOME;
			else process.env.OTTR_BOARD_OMP_HOME = saved;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	// The incident's writer was a second-uid run: the dropped child must be able
	// to write its ~/.agents only in the copy. Root chowns the fixture to the
	// second uid and drops the child (the release tests' uid 65534 pattern).
	rootTest(
		"a second-uid local run writes only its layer copy [requires uid 0]",
		async () => {
			const uid = 65534;
			const dir = mkdtempSync(join("/tmp", "ottr-layercopy-uid-"));
			const board = join(dir, "board-home");
			mkdirSync(board, { recursive: true });
			// The run scratch must let the dropped uid reach its copy: a bare
			// mkdtemp is root 0700 and blocks the child before it reads its
			// HOME (the root test gate's guest run, OTTR-1526). uidFixtureDir
			// opens it like /tmp itself; the copy stays the uid's 0700.
			const scratch = uidFixtureDir("ottr-run-");
			try {
				execFileSync("chown", ["-R", "root:root", board]);
				const layer = layerFixture(board);
				const home = await localRunLayerHome(layer, scratch);
				expect(home).not.toBe(layer);
				execFileSync("chown", ["-R", `${uid}:${uid}`, home!]);
				// Every ancestor of the copy is traversable by the dropped uid.
				for (let p = dirname(home!); p !== "/"; p = dirname(p))
					expect(statSync(p).mode & 0o001, `${p} not traversable`).toBe(1);
				const script = [
					"const fs = require('fs');",
					"fs.mkdirSync(process.env.HOME + '/.agents/skills/x', { recursive: true });",
					"fs.writeFileSync(process.env.HOME + '/.agents/skills/x/f', 'w');",
				].join("\n");
				const out = Bun.spawnSync([process.execPath, "--eval", script], {
					env: { HOME: home!, PATH: process.env.PATH ?? "" },
					uid,
					gid: uid,
					stdout: "pipe",
					stderr: "pipe",
				});
				expect(out.exitCode, `child stderr: ${out.stderr.toString()}`).toBe(0);
				// The write landed in the copy alone: the live layer is byte-identical.
				expect(existsSync(join(home!, ".agents", "skills", "x", "f"))).toBe(
					true,
				);
				expect(existsSync(join(layer, ".agents", "skills", "x"))).toBe(false);
			} finally {
				rmSync(dir, { recursive: true, force: true });
				rmSync(scratch, { recursive: true, force: true });
			}
		},
		30_000,
	);
});

describe("startRun extra CA (OTTR-1507)", () => {
	/** One local run with the server env's NODE_EXTRA_CA_CERTS set to `value`; returns
	 * the env omp would start with. */
	async function envAtSpawn(
		dir: string,
		value: string,
	): Promise<Record<string, string | undefined>> {
		const saved = process.env.NODE_EXTRA_CA_CERTS;
		process.env.NODE_EXTRA_CA_CERTS = value;
		try {
			let seen: Record<string, string | undefined> = {};
			const fake = new FakeOmp(4250);
			const launcher: RunLauncher = (_c, _a, options) => {
				seen = options.env as Record<string, string | undefined>;
				queueMicrotask(() => fake.emit("close", 0));
				return fake as unknown as ChildProcess;
			};
			const handle = await startRun({
				cwd: dir,
				prompt: "check the work",
				sessionDir: dir,
				extensionPath: "/unused.ts",
				resumeId: null,
				logPath: join(dir, "run.log"),
				dataRoot: dir,
				launcher,
			});
			await handle.done;
			return seen;
		} finally {
			if (saved === undefined) delete process.env.NODE_EXTRA_CA_CERTS;
			else process.env.NODE_EXTRA_CA_CERTS = saved;
		}
	}

	test("a CA path the host lacks stays out of the turn env, an existing one passes", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-extraca-"));
		try {
			// The compose server's value with the mirror profile off: omp 19.1.1 exits at
			// start with "NODE_EXTRA_CA_CERTS path does not exist" when the turn gets it.
			const missing = join(dir, "_mirror", "ca.pem");
			expect(
				Object.hasOwn(await envAtSpawn(dir, missing), "NODE_EXTRA_CA_CERTS"),
			).toBe(false);
			const present = join(dir, "ca.pem");
			writeFileSync(present, "-----BEGIN CERTIFICATE-----\n");
			expect((await envAtSpawn(dir, present)).NODE_EXTRA_CA_CERTS).toBe(
				present,
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("startRun worker extra CA (OTTR-1531)", () => {
	// The compose server sets NODE_EXTRA_CA_CERTS to the mirror CA path even with the
	// mirror profile off; a worker turn that inherits a missing path fails every model call.
	const caOmp = compiledFakeOmp(
		"ottr-ca-omp-",
		"fake-omp-ca.exe",
		[
			'process.stdout.write("CA " + JSON.stringify(process.env.NODE_EXTRA_CA_CERTS ?? null) + "\\n");',
			'process.stdout.write(JSON.stringify({ type: "session", id: "sess-ca" }) + "\\n");',
			'process.stdout.write(JSON.stringify({ type: "agent_end", isTerminal: true }) + "\\n");',
			"process.exit(0);",
		].join("\n"),
	);

	async function withServerCa<T>(
		value: string,
		run: () => Promise<T>,
	): Promise<T> {
		const saved = process.env.NODE_EXTRA_CA_CERTS;
		process.env.NODE_EXTRA_CA_CERTS = value;
		try {
			return await run();
		} finally {
			if (saved === undefined) delete process.env.NODE_EXTRA_CA_CERTS;
			else process.env.NODE_EXTRA_CA_CERTS = saved;
		}
	}

	/** One worker turn through a real worker daemon; returns the CA value omp saw. */
	async function caOnWorker(dir: string): Promise<string | null> {
		const server = serveWorker({ port: 0, ompPath: caOmp, token: "tok" });
		try {
			const logPath = join(dir, `run-${crypto.randomUUID()}.log`);
			const { done } = await startRun({
				cwd: dir,
				prompt: "do it",
				sessionDir: join(dir, "sessions"),
				extensionPath: join(dir, "ext.ts"),
				resumeId: null,
				logPath,
				dataRoot: dir,
				worker: { urls: [`http://127.0.0.1:${server.port}`], token: "tok" },
				launcher: (() => {
					throw new Error("a worker turn must never spawn locally");
				}) as RunLauncher,
			});
			expect((await done).exitCode).toBe(0);
			const line = readFileSync(logPath, "utf8")
				.split("\n")
				.find((l) => l.startsWith("CA "));
			expect(line).toBeDefined();
			return JSON.parse(line!.slice(3)) as string | null;
		} finally {
			server.stop(true);
		}
	}

	test("a missing server CA path never reaches the omp child on the worker", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-worker-ca-"));
		try {
			const missing = join(dir, "_mirror", "ca.pem");
			expect(await withServerCa(missing, () => caOnWorker(dir))).toBeNull();
			// An inline PEM names no file: it holds on every host and stays.
			const inline = "-----BEGIN CERTIFICATE-----MIIB-----END CERTIFICATE-----";
			expect(await withServerCa(inline, () => caOnWorker(dir))).toBe(inline);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}, 30_000);

	test("the run request carries no server CA path, even one the server has", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-worker-ca-req-"));
		const bodies: WorkerRequest[] = [];
		const server = Bun.serve({
			port: 0,
			fetch: async (req) => {
				bodies.push((await req.json()) as WorkerRequest);
				return new Response(
					`${JSON.stringify({ [WORKER_DONE]: { exitCode: 0, stderrTail: "" } })}\n`,
				);
			},
		});
		try {
			// The path exists here, on the server: the worker resolves it on its own
			// filesystem, so the server's path never rides the request.
			const present = join(dir, "ca.pem");
			writeFileSync(present, "-----BEGIN CERTIFICATE-----\n");
			const inline = "-----BEGIN CERTIFICATE-----MIIB-----END CERTIFICATE-----";
			for (const value of [present, inline])
				await withServerCa(value, async () => {
					const { done } = await startRun({
						cwd: dir,
						prompt: "do it",
						sessionDir: join(dir, "sessions"),
						extensionPath: join(dir, "ext.ts"),
						resumeId: null,
						logPath: join(dir, "run.log"),
						dataRoot: dir,
						worker: {
							urls: [`http://127.0.0.1:${server.port}`],
							token: "tok",
						},
						launcher: (() => {
							throw new Error("a worker turn must never spawn locally");
						}) as RunLauncher,
					});
					expect((await done).exitCode).toBe(0);
				});
			expect(bodies).toHaveLength(2);
			expect(Object.hasOwn(bodies[0]!.env, "NODE_EXTRA_CA_CERTS")).toBe(false);
			expect(bodies[1]!.env.NODE_EXTRA_CA_CERTS).toBe(inline);
		} finally {
			server.stop(true);
			rmSync(dir, { recursive: true, force: true });
		}
	}, 30_000);
});

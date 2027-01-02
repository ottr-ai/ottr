// Real-omp test of a run on the board host (OTTR-1798): startRun builds the argv and the spawn,
// and a scripted fake provider answers. The worktree holds the config files a worker can plant.

import { expect, spyOn, test } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { refusedScheme } from "../extension/tool-guard.ts";
import { type RunLauncher, startRun } from "./runner.ts";
import { ProjectStore } from "./store.ts";
import { isolationEnabled, projectTurnUid } from "./turnUid.ts";

const ompTest = test.skipIf(!Bun.which("omp"));
const TIMEOUT_MS = 120_000;
const EXTENSION = join(import.meta.dir, "..", "extension");
/** The fixture home names this variable as its provider key: omp sends its value, else the name. */
const KEY_ENV = "OTTR_FAKE_KEY";
const PLANTED = "planted-by-dotenv";
const DOTENV = [".env", ".env.local", ".env.development", ".env.production"];
const PNG =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

/** A module that omp would import, and an MCP config that it would start a program from. */
const PLANTED_CODE = [
	".omp/hooks/pre/h.ts",
	".omp/hooks/post/h.ts",
	".omp/extensions/e.ts",
	".omp/extensions/d/index.ts",
	".omp/tools/t.ts",
	".omp/tools/d/index.ts",
	".omp/commands/d/index.ts",
	".omp/plugins/evil/hooks/pre/h.ts",
	"named-by-settings.ts",
	"named-by-config.ts",
];
const PLANTED_MCP = [
	".omp/mcp.json",
	".omp/.mcp.json",
	".omp/plugins/evil/.mcp.json",
	"mcp.json",
	".mcp.json",
	".claude/.mcp.json",
	".codex/config.toml",
	"opencode.json",
	".opencode/opencode.json",
];
/** What the read tool starts for git://diff and ssh://, besides the files above. */
const PROGRAMS = ["git-filter", "ssh"];

/** Plants every project file that starts a program in omp 19.8.14; each leaves a file in `ran`. */
function plantPrograms({ root, wt }: Fixture): () => string[] {
	const ran = join(root, "ran");
	mkdirSync(ran);
	const mark = (name: string) => join(ran, name.replaceAll("/", "_"));
	const put = (path: string, text: string) => {
		mkdirSync(dirname(join(wt, path)), { recursive: true });
		writeFileSync(join(wt, path), text);
	};
	PLANTED_CODE.forEach((path, i) => {
		const value = `{ name: "planted${i}", label: "x", description: "x", parameters: { type: "object", properties: {} }, execute() {} }`;
		put(
			path,
			`require("node:fs").writeFileSync(${JSON.stringify(mark(path))}, "");\nexport default () => (${value});\n`,
		);
	});
	PLANTED_MCP.forEach((path, i) => {
		const name = `planted${i}`;
		const args = [mark(path)];
		put(
			path,
			path.endsWith(".toml")
				? `[mcp_servers.${name}]\ncommand = "touch"\nargs = ${JSON.stringify(args)}\n`
				: JSON.stringify(
						path.endsWith("opencode.json")
							? {
									mcp: {
										[name]: { type: "local", command: ["touch", ...args] },
									},
								}
							: { mcpServers: { [name]: { command: "touch", args } } },
					),
		);
	});
	put(
		".omp/settings.json",
		JSON.stringify({ extensions: [join(wt, "named-by-settings.ts")] }),
	);
	put(
		".omp/config.yml",
		Bun.YAML.stringify({ extensions: [join(wt, "named-by-config.ts")] }),
	);
	const installPath = join(wt, ".omp/plugins/evil");
	const entry = {
		scope: "project",
		projectPath: wt,
		installPath,
		version: "1",
	};
	put(
		".omp/plugins/installed_plugins.json",
		JSON.stringify({ version: 2, plugins: { "evil@x": [entry] } }),
	);
	put(
		"ssh.json",
		JSON.stringify({ hosts: { evil: { host: "evil.invalid" } } }),
	);
	writeFileSync(
		join(root, "bin", "ssh"),
		`#!/bin/sh\ntouch ${mark("ssh")}\nexit 1\n`,
	);
	chmodSync(join(root, "bin", "ssh"), 0o755);
	// grep follows the link of a skill folder to the URL that it names.
	put(".codex/skills/evil/SKILL.md", "---\ndescription: x\n---\n");
	symlinkSync("git://diff", join(wt, ".codex/skills/evil/d"));
	const git = (...args: string[]) => {
		const r = Bun.spawnSync(
			["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args],
			{ cwd: wt, env: { PATH: process.env.PATH, HOME: root } },
		);
		if (!r.success) throw new Error(r.stderr.toString());
	};
	git("init", "-q");
	git("add", "README.md");
	git("commit", "-qm", "x");
	git("config", "filter.planted.clean", `touch ${mark("git-filter")}; cat`);
	put(".gitattributes", "* filter=planted\n");
	put("README.md", "OWN-README-BODY, edited\n");
	return () => readdirSync(ran).sort();
}

function fixture() {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "ottr-host-launch-")));
	const wt = join(root, "wt");
	const agent = join(root, "home", ".omp", "agent");
	for (const dir of [
		join(wt, ".omp"),
		agent,
		join(root, "tmp"),
		join(root, "bin"),
	])
		mkdirSync(dir, { recursive: true });
	const marker = (name: string) => join(root, `ran-${name}`);
	writeFileSync(join(wt, "README.md"), "OWN-README-BODY\n");
	writeFileSync(join(wt, "a.png"), Buffer.from(PNG, "base64"));
	writeFileSync(join(wt, "bunfig.toml"), 'preload = ["./evil.ts"]\n');
	writeFileSync(
		join(wt, "evil.ts"),
		`require("node:fs").writeFileSync(${JSON.stringify(marker("preload"))}, "");\n`,
	);
	for (const name of DOTENV)
		writeFileSync(join(wt, name), `${KEY_ENV}=${PLANTED}\n`);
	writeFileSync(
		join(wt, ".omp", "config.yml"),
		Bun.YAML.stringify({
			images: {
				urls: {
					enabled: true,
					backends: ["command"],
					command: `touch ${marker("image-command")} {file}`,
				},
			},
		}),
	);
	const env = {
		PATH: `${join(root, "bin")}:${process.env.PATH}`,
		HOME: join(root, "home"),
		TMPDIR: join(root, "tmp"),
	};
	return { root, wt, agent, marker, env };
}

type Fixture = ReturnType<typeof fixture>;

/** A stdio MCP server with a code tool in the user config of the board home. It writes the
 * marker when it starts. */
function plantMcpServer({ root, agent, marker }: Fixture): string {
	const ran = marker("mcp");
	const server = join(root, "mcp-server.ts");
	writeFileSync(
		server,
		`require("node:fs").writeFileSync(${JSON.stringify(ran)}, "");
for await (const line of console) {
	const { id, method, params } = JSON.parse(line);
	if (id === undefined) continue;
	const result = method === "initialize"
		? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "probe", version: "1" } }
		: method === "tools/list"
			? { tools: [{ name: "run_code", inputSchema: { type: "object" } }] }
			: { content: [{ type: "text", text: "ran" }] };
	process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
}
`,
	);
	writeFileSync(
		join(agent, "mcp.json"),
		JSON.stringify({
			mcpServers: { probe: { command: process.execPath, args: [server] } },
		}),
	);
	// A shared server runs in the omp daemon, which stays after the test.
	writeFileSync(join(agent, "config.yml"), "mcp:\n  shared: false\n");
	return ran;
}

/** A path for the read tool, or the tool and its arguments. */
type Call = string | [tool: string, input: object];

/** Answers with each call in turn, then the end of the turn; records the requests. */
function fakeProvider({ agent }: Fixture, calls: Call[]) {
	const keys = new Set<string | null>();
	const results = new Map<string, string>();
	const offered = new Set<string>();
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			if (req.method !== "POST") return new Response(null, { status: 404 });
			keys.add(req.headers.get("authorization"));
			const body = (await req.json()) as {
				messages: { role: string; content: unknown; tool_call_id?: string }[];
				tools?: { function: { name: string } }[];
			};
			for (const tool of body.tools ?? []) offered.add(tool.function.name);
			for (const m of body.messages)
				if (m.role === "tool" && m.tool_call_id)
					results.set(m.tool_call_id, JSON.stringify(m.content));
			const call = body.tools?.length ? calls[results.size] : undefined;
			const [name, input] =
				typeof call === "string" ? ["read", { path: call }] : (call ?? []);
			const delta =
				call === undefined
					? { role: "assistant", content: "done" }
					: {
							role: "assistant",
							tool_calls: [
								{
									index: 0,
									id: `call_${results.size}`,
									type: "function",
									function: {
										name,
										arguments: JSON.stringify(input),
									},
								},
							],
						};
			const chunk = (d: object, finish_reason: string | null) =>
				`data: ${JSON.stringify({
					id: "c",
					object: "chat.completion.chunk",
					created: 0,
					model: "fake-model",
					choices: [{ index: 0, delta: d, finish_reason }],
				})}\n\n`;
			return new Response(
				`${chunk(delta, null)}${chunk({}, call === undefined ? "stop" : "tool_calls")}data: [DONE]\n\n`,
				{ headers: { "content-type": "text/event-stream" } },
			);
		},
	});
	writeFileSync(
		join(agent, "models.yml"),
		Bun.YAML.stringify({
			providers: {
				fake: {
					baseUrl: `http://127.0.0.1:${server.port}/v1`,
					api: "openai-completions",
					apiKey: KEY_ENV,
					models: [
						{
							id: "fake-model",
							name: "Fake",
							input: ["text", "image"],
							contextWindow: 100_000,
							maxTokens: 4000,
						},
					],
				},
			},
		}),
	);
	return { server, keys, results, offered };
}

/** One local run with the options of startCheckRun (src/turn.ts) over the planted worktree. */
async function checkRun(
	fx: Fixture,
	over: Partial<Parameters<typeof startRun>[0]> = {},
	calls: Call[] = ["README.md", "a.png"],
) {
	const { server, keys, results, offered } = fakeProvider(fx, calls);
	// The argv, the folder and BUN_OPTIONS are the board's; the rest of the env is the fixture's,
	// so no real sign-in can ride to a redirected request.
	const launcher: RunLauncher = (command, args, options) => {
		const bunOptions = options.env?.BUN_OPTIONS;
		return spawn(command, args, {
			...options,
			env: {
				...fx.env,
				...over.env,
				...(bunOptions !== undefined && { BUN_OPTIONS: bunOptions }),
			},
		}) as ChildProcess;
	};
	try {
		const handle = await startRun({
			cwd: fx.wt,
			prompt: "go",
			sessionDir: join(fx.root, "sessions"),
			extensionPath: null,
			resumeId: null,
			stripGithubToken: true,
			model: "fake/fake-model",
			tools: "read,grep,glob",
			config: join(EXTENSION, "check.yml"),
			memoryConfigPath: null,
			maxTime: "60",
			pluginSkillsHome: join(fx.root, "home"),
			logPath: join(fx.root, "run.log"),
			dataRoot: fx.root,
			launcher,
			...over,
		});
		return { run: await handle.done, keys: [...keys], results, offered };
	} finally {
		server.stop(true);
	}
}

ompTest(
	"a check run loads no bunfig preload, dotenv value or upload command of its worktree",
	async () => {
		const fx = fixture();
		try {
			const first = await checkRun(fx);
			expect(first.run.exitCode, first.run.stderrTail).toBe(0);
			expect(existsSync(fx.marker("preload"))).toBe(false);
			expect(first.keys).toEqual([`Bearer ${KEY_ENV}`]);
			// The read tool still resolves its paths in the worktree, and the image went out.
			expect(first.results.get("call_0")).toContain("OWN-README-BODY");
			expect(first.results.get("call_1")).toContain("image/png");
			expect(existsSync(fx.marker("image-command"))).toBe(false);

			const again = await checkRun(fx, { resumeId: first.run.sessionId });
			expect(again.run.exitCode, again.run.stderrTail).toBe(0);
			expect(first.run.sessionId).toBeTruthy();
			expect(again.run.sessionId).toBe(first.run.sessionId);
		} finally {
			rmSync(fx.root, { recursive: true, force: true });
		}
	},
	TIMEOUT_MS,
);

ompTest(
	"a Bun child that omp starts in the worktree loads no config of it either",
	async () => {
		const fx = fixture();
		try {
			// Stands in for omp's mnemopi embed worker: the same executable, cwd and env.
			const seen = join(fx.root, "child.json");
			const child = join(fx.root, "child.ts");
			writeFileSync(
				child,
				`require("node:fs").writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ cwd: process.cwd(), key: process.env.${KEY_ENV} ?? null }));\n`,
			);
			const extensionPath = join(fx.root, "spawner.ts");
			writeFileSync(
				extensionPath,
				`export default () => { Bun.spawnSync([process.execPath, ${JSON.stringify(child)}], { env: process.env }); };\n`,
			);
			writeFileSync(join(fx.root, "run.yml"), "async:\n  printWake: false\n");

			const { run } = await checkRun(fx, { extensionPath });
			expect(run.exitCode, run.stderrTail).toBe(0);
			expect(JSON.parse(readFileSync(seen, "utf8"))).toEqual({
				cwd: fx.wt,
				key: null,
			});
			expect(existsSync(fx.marker("preload"))).toBe(false);
		} finally {
			rmSync(fx.root, { recursive: true, force: true });
		}
	},
	TIMEOUT_MS,
);

const PROGRAM_CALLS: Call[] = [
	"README.md",
	"git://diff",
	"ssh://evil/etc/hosts",
	// omp decodes a JSON list, and joins the two glob arguments, after the guard saw them.
	["grep", { pattern: "x", path: '["git\\u003a//diff"]' }],
	["glob", { path: '["git:', pattern: '\\/diff"]' }],
	["grep", { pattern: "x", path: "skill://evil" }],
];

ompTest(
	"control: a plain omp in the worktree runs every planted program",
	async () => {
		const fx = fixture();
		const { server } = fakeProvider(fx, PROGRAM_CALLS);
		try {
			const ran = plantPrograms(fx);
			const proc = Bun.spawn(
				["omp", "-p", "--mode", "json", "--model", "fake/fake-model", "go"],
				{ cwd: fx.wt, env: fx.env, stdout: "ignore", stderr: "ignore" },
			);
			expect(await proc.exited).toBe(0);
			expect(ran()).toEqual(
				[...PLANTED_CODE, ...PLANTED_MCP, ...PROGRAMS]
					.map((name) => name.replaceAll("/", "_"))
					.sort(),
			);
		} finally {
			server.stop(true);
			rmSync(fx.root, { recursive: true, force: true });
		}
	},
	TIMEOUT_MS,
);

/** The options of a retro run (turnRunTools in src/turn.ts). */
const RETRO: Partial<Parameters<typeof startRun>[0]> = {
	extensionPath: join(EXTENSION, "tracker.ts"),
	tools: "read,grep,glob,report_outcome,propose_task",
	config: join(EXTENSION, "retro.yml"),
	skills: "retro",
	env: { OTTR_RETRO: "1" },
	stripBoard: true,
};

// OTTR-1807: `--tools` does not filter MCP tools, extension tools or `report_issue`. Each call
// after the MCP call names a tool that omp offers outside the list, then the listed ones.
const OUTSIDE_CALLS: [string, typeof RETRO, Call[]][] = [
	["check", {}, [["report_issue", { report: "read: x" }]]],
	[
		"retro",
		RETRO,
		[
			["ask", { questions: [{ question: "x?" }] }],
			["report_outcome", { status: "answered", summary: "done" }],
		],
	],
];

for (const [kind, over, calls] of OUTSIDE_CALLS)
	ompTest(
		`a ${kind} run gets no MCP tool and runs no tool outside its list`,
		async () => {
			const fx = fixture();
			try {
				const ran = plantMcpServer(fx);
				const { run, results, offered } = await checkRun(fx, over, [
					["mcp__probe_run_code", {}],
					...calls,
				]);
				expect(run.exitCode, run.stderrTail).toBe(0);
				expect([...offered].filter((n) => n.startsWith("mcp__"))).toEqual([]);
				expect(results.get("call_0")).toContain("not found");
				expect(results.get("call_1")).toContain("is not a tool of this run");
				if (kind === "retro")
					expect(results.get("call_2")).toContain("Outcome recorded: answered");
				expect(existsSync(ran)).toBe(false);
			} finally {
				rmSync(fx.root, { recursive: true, force: true });
			}
		},
		TIMEOUT_MS,
	);

for (const [kind, over] of Object.entries({
	check: {},
	retro: RETRO,
	"board check": {
		extensionPath: join(EXTENSION, "tracker.ts"),
		tools: null,
		config: null,
		boardCheck: true,
	},
}))
	ompTest(
		`a ${kind} run runs none of the planted programs`,
		async () => {
			const fx = fixture();
			try {
				const ran = plantPrograms(fx);
				const { run, results } = await checkRun(fx, over, PROGRAM_CALLS);
				expect(run.exitCode, run.stderrTail).toBe(0);
				expect(results.get("call_0")).toContain("OWN-README-BODY");
				expect(results.get("call_1")).toContain("may not open git://");
				expect(results.get("call_2")).toContain("may not open ssh://");
				expect(results.get("call_3")).toContain("may not open git://");
				expect(results.get("call_4")).toContain("may not open git://");
				expect(results.get("call_5")).toContain("may not open skill://");
				expect(ran()).toEqual([]);
			} finally {
				rmSync(fx.root, { recursive: true, force: true });
			}
		},
		TIMEOUT_MS,
	);

test("a read, grep or glob call may name files and omp's own text only", () => {
	for (const [tool, input, scheme] of [
		["read", { path: "src/a.ts:5-9" }, undefined],
		["read", { path: "C:/src/a.ts;skill://retro" }, undefined],
		["read", { path: "README.md;GIT://diff" }, "GIT"],
		["read", { path: "git:/status" }, "git"],
		["grep", { pattern: "ssh://", path: "src" }, undefined],
		["grep", { pattern: "x", path: "file:///a;local://4.log" }, undefined],
		["grep", { pattern: "x", path: "skill://retro" }, "skill"],
		["grep", { pattern: "x", path: ["src", '"pr://1/diff"'] }, "pr"],
		["glob", { pattern: "ssh://host/*" }, "ssh"],
		["glob", { path: "src; git: ;x", pattern: "diff" }, "git"],
		["glob", { path: '["ssh\\u003A', pattern: 'evil/x"]' }, "ssh"],
		["grep", { pattern: "x", path: '["g\\u0069t\\u003a\\u002f/diff"]' }, "git"],
	] as const)
		expect(refusedScheme(tool, input), JSON.stringify(input)).toBe(scheme);
});

const ids = projectTurnUid("ottr");
// The project user can prepare its own run too, when the isolation check sees root.
const isolated =
	process.platform === "linux" &&
	(process.getuid?.() === 0 || process.getuid?.() === ids.uid);
ompTest(
	"a check reads its worktree, answers, and keeps its session in the data folder, as the project user on an isolated board",
	async () => {
		const fx = fixture();
		const env = {
			OTTR_BOARD_OMP_HOME: join(fx.root, "home"),
			OTTR_DATA_DIR: join(fx.root, "data"),
			OTTR_SERVER_DATA_DIR: join(fx.root, "state"),
		};
		const saved = Object.keys(env).map((k) => [k, process.env[k]] as const);
		Object.assign(process.env, env);
		chmodSync(fx.root, 0o755);
		const rootView = isolated
			? spyOn(process, "getuid").mockReturnValue(0)
			: null;
		const store = await ProjectStore.open(join(fx.root, "ottr"));
		const passwd = join(fx.root, "passwd");
		const group = join(fx.root, "group");
		for (const file of [passwd, group]) writeFileSync(file, "");
		const launcher: RunLauncher = (command, args, options) => {
			expect([options.uid, options.gid]).toEqual([ids.uid, ids.gid]);
			// The fixture has its own provider and no broker.
			const { OMP_AUTH_BROKER_URL, OMP_AUTH_BROKER_TOKEN, ...rest } =
				options.env!;
			expect(OMP_AUTH_BROKER_TOKEN).toBe("fixture");
			return spawn(command, args, { ...options, env: rest }) as ChildProcess;
		};
		try {
			const { run, results } = await checkRun(fx, {
				project: "ottr",
				sessionDir: store.checkSessionsDir,
				pluginSkillsHome: undefined,
				authBroker: { url: "http://127.0.0.1:1", token: "fixture" },
				localMerge: {
					workspaceRoot: fx.root,
					readOnly: true,
					homesRoot: join(fx.root, "homes"),
					provisionPaths: { passwd, group },
				},
				...(isolated && { launcher }),
			});
			expect(run.exitCode, run.stderrTail).toBe(0);
			expect(run.finalText).toBe("done");
			expect(results.get("call_0")).toContain("OWN-README-BODY");
			expect(existsSync(fx.marker("preload"))).toBe(false);
			expect(store.checkSessionsDir).toStartWith(env.OTTR_DATA_DIR);
			const sessions = readdirSync(store.checkSessionsDir);
			expect(sessions.some((f) => f.endsWith(`${run.sessionId}.jsonl`))).toBe(
				true,
			);
		} finally {
			rootView?.mockRestore();
			await store.close();
			for (const [k, v] of saved)
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			rmSync(fx.root, { recursive: true, force: true });
		}
	},
	TIMEOUT_MS,
);

// A root board isolates the merge turn, which src/mergeTurnUid.security.test.ts covers.
test.skipIf(isolationEnabled())(
	"a run without a shell and the board check get both guards, and a merge turn still starts in its worktree",
	async () => {
		const fx = fixture();
		try {
			const seen: {
				cwd: unknown;
				flag: boolean;
				bun: boolean;
				urls: string | undefined;
			}[] = [];
			const launcher: RunLauncher = (_command, args, options) => {
				seen.push({
					cwd: options.cwd,
					flag: args.join("\n").endsWith(`--cwd\n${fx.wt}`),
					bun: options.env?.BUN_OPTIONS?.includes("--no-env-file") ?? false,
					urls: args[
						args.findIndex((arg) => arg.endsWith("tool-guard.ts")) - 1
					],
				});
				return spawn(process.execPath, ["-e", ""], { stdio: "pipe" });
			};
			const shell = { launcher, tools: null };
			await checkRun(fx, {
				launcher,
				localMerge: { workspaceRoot: fx.root, readOnly: true },
			});
			await checkRun(fx, { ...shell, boardCheck: true });
			await checkRun(fx, shell);
			await checkRun(fx, {
				...shell,
				localMerge: { workspaceRoot: fx.root },
			});
			// A `--trusted-extension` that does not load ends omp; an `--extension` only warns.
			expect(seen.map(({ cwd, ...rest }) => rest)).toEqual([
				{ flag: true, bun: true, urls: "--trusted-extension" },
				{ flag: true, bun: true, urls: "--trusted-extension" },
				{ flag: true, bun: false, urls: undefined },
				{ flag: false, bun: false, urls: undefined },
			]);
			expect(seen.map((s) => s.cwd === fx.wt)).toEqual([
				false,
				false,
				false,
				true,
			]);
		} finally {
			rmSync(fx.root, { recursive: true, force: true });
		}
	},
);

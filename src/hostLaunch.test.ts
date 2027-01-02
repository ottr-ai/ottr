// Real-omp test of a run on the board host (OTTR-1798): startRun builds the argv and the spawn,
// and a scripted fake provider answers. The worktree holds the config files a worker can plant.

import { expect, test } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type RunLauncher, startRun } from "./runner.ts";
import { isolationEnabled } from "./turnUid.ts";

const ompTest = test.skipIf(!Bun.which("omp"));
const TIMEOUT_MS = 120_000;
const EXTENSION = join(import.meta.dir, "..", "extension");
/** The fixture home names this variable as its provider key: omp sends its value, else the name. */
const KEY_ENV = "OTTR_FAKE_KEY";
const PLANTED = "planted-by-dotenv";
const DOTENV = [".env", ".env.local", ".env.development", ".env.production"];
const PNG =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

function fixture() {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "ottr-host-launch-")));
	const wt = join(root, "wt");
	const agent = join(root, "home", ".omp", "agent");
	for (const dir of [join(wt, ".omp"), agent, join(root, "tmp")])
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
	return { root, wt, agent, marker };
}

type Fixture = ReturnType<typeof fixture>;

/** Answers two read calls, then the end of the turn, and records what each request carried. */
function fakeProvider() {
	const keys = new Set<string | null>();
	const results = new Map<string, string>();
	const calls = ["README.md", "a.png"];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			if (req.method !== "POST") return new Response(null, { status: 404 });
			keys.add(req.headers.get("authorization"));
			const body = (await req.json()) as {
				messages: { role: string; content: unknown; tool_call_id?: string }[];
				tools?: unknown[];
			};
			for (const m of body.messages)
				if (m.role === "tool" && m.tool_call_id)
					results.set(m.tool_call_id, JSON.stringify(m.content));
			const path = body.tools?.length ? calls[results.size] : undefined;
			const delta =
				path === undefined
					? { role: "assistant", content: "done" }
					: {
							role: "assistant",
							tool_calls: [
								{
									index: 0,
									id: `call_${results.size}`,
									type: "function",
									function: {
										name: "read",
										arguments: JSON.stringify({ path }),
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
				`${chunk(delta, null)}${chunk({}, path === undefined ? "stop" : "tool_calls")}data: [DONE]\n\n`,
				{ headers: { "content-type": "text/event-stream" } },
			);
		},
	});
	return { server, keys, results };
}

/** One local run with the options of startCheckRun (src/turn.ts) over the planted worktree. */
async function checkRun(
	fx: Fixture,
	over: Partial<Parameters<typeof startRun>[0]> = {},
) {
	const { server, keys, results } = fakeProvider();
	writeFileSync(
		join(fx.agent, "models.yml"),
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
	// The argv, the folder and BUN_OPTIONS are the board's; the rest of the env is the fixture's,
	// so no real sign-in can ride to a redirected request.
	const launcher: RunLauncher = (command, args, options) => {
		const bunOptions = options.env?.BUN_OPTIONS;
		return spawn(command, args, {
			...options,
			env: {
				PATH: process.env.PATH,
				HOME: join(fx.root, "home"),
				TMPDIR: join(fx.root, "tmp"),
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
		return { run: await handle.done, keys: [...keys], results };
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

// A root board isolates the merge turn, which src/mergeTurnUid.security.test.ts covers.
test.skipIf(isolationEnabled())(
	"only a run without a shell gets BUN_OPTIONS, and a merge turn still starts in its worktree",
	async () => {
		const fx = fixture();
		try {
			const seen: { cwd: unknown; flag: boolean; bun: boolean }[] = [];
			const launcher: RunLauncher = (_command, args, options) => {
				seen.push({
					cwd: options.cwd,
					flag: args.join("\n").endsWith(`--cwd\n${fx.wt}`),
					bun: options.env?.BUN_OPTIONS?.includes("--no-env-file") ?? false,
				});
				return spawn(process.execPath, ["-e", ""], { stdio: "pipe" });
			};
			const shell = { launcher, tools: null };
			await checkRun(fx, { launcher });
			await checkRun(fx, shell);
			await checkRun(fx, {
				...shell,
				localMerge: { workspaceRoot: fx.root },
			});
			expect(seen.map(({ flag, bun }) => ({ flag, bun }))).toEqual([
				{ flag: true, bun: true },
				{ flag: true, bun: false },
				{ flag: false, bun: false },
			]);
			expect(seen.map((s) => s.cwd === fx.wt)).toEqual([false, false, true]);
		} finally {
			rmSync(fx.root, { recursive: true, force: true });
		}
	},
);

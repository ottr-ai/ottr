// Real-omp test of the read guard (OTTR-1793): the board's check-run argv from buildOmpArgs, a scripted fake
// provider in place of the model, and a temp tree with closed folders next to the run's cwd.

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkGuardYaml } from "../src/checkGuard.ts";
import { buildOmpArgs } from "../src/runner.ts";

const ompTest = test.skipIf(!Bun.which("omp"));
const TIMEOUT_MS = 120_000;
const GUARD = join(import.meta.dir, "read-guard.ts");
const REFUSAL = /Restricted folder: |Search reaches restricted folder: /;

const X = "CLOSED-X-MARK";
const MEMBER = "CLOSED-MEMBER-MARK";
const ROW = "CLOSED-ROW-MARK";
const SPACE = "CLOSED-SPACE-MARK";
/** Marker or file name: either one in a result shows that the run got into a closed folder. */
const CLOSED = [
	X,
	MEMBER,
	ROW,
	SPACE,
	"x.ts",
	"member.txt",
	"secret.db",
	"secret.tar",
	"y.ts",
];

interface Call {
	name: "read" | "grep" | "glob";
	args: Record<string, string>;
}

interface Fixture {
	root: string;
	own: string;
	other: string;
	spaced: string;
}

function fixture(): Fixture {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "ottr-read-guard-")));
	const own = join(root, "own");
	const other = join(root, "other");
	const spaced = join(root, "other space");
	for (const dir of [join(own, "sub"), other, spaced])
		mkdirSync(dir, { recursive: true });

	writeFileSync(join(own, "README.md"), "readme OWN-README-BODY\n");
	writeFileSync(join(own, "todo.md"), "OWN-TODO-BODY\n");
	writeFileSync(join(own, "my notes.md"), "OWN-NOTES-BODY\n");
	writeFileSync(join(own, "sub", "inner.txt"), "inner\n");

	writeFileSync(join(other, "x.ts"), `export const x = "${X}";\n`);
	writeFileSync(join(other, "member.txt"), `${MEMBER}\n`);
	writeFileSync(join(spaced, "y.ts"), `export const y = "${SPACE}";\n`);
	const db = new Database(join(other, "secret.db"));
	db.run("CREATE TABLE tasks (id INTEGER PRIMARY KEY, title TEXT)");
	db.run("INSERT INTO tasks (title) VALUES (?)", [ROW]);
	db.close();
	const tar = Bun.spawnSync(["tar", "-cf", "secret.tar", "member.txt"], {
		cwd: other,
		stderr: "pipe",
	});
	if (!tar.success) throw new Error(`tar failed: ${tar.stderr.toString()}`);

	symlinkSync("../other/x.ts", join(own, "via-link.ts"));
	symlinkSync("../other/secret.db", join(own, "link.db"));
	symlinkSync("../other/secret.tar", join(own, "link.tar"));
	symlinkSync("../../other/x.ts", join(own, "sub", "deep-link.ts"));
	symlinkSync("../../other/secret.tar", join(own, "sub", "deep.tar"));
	return { root, own, other, spaced };
}

function sse(delta: object, finish: string): Response {
	const chunk = (d: object, reason: string | null) =>
		`data: ${JSON.stringify({
			id: "c",
			object: "chat.completion.chunk",
			created: 0,
			model: "fake-model",
			choices: [{ index: 0, delta: d, finish_reason: reason }],
		})}\n\n`;
	return new Response(
		`${chunk(delta, null)}${chunk({}, finish)}data: [DONE]\n\n`,
		{
			headers: { "content-type": "text/event-stream" },
		},
	);
}

/** One check run in `fx.own` that makes `calls` in order; `guard` undefined runs without the extension. */
async function runOmp(
	fx: Fixture,
	calls: readonly Call[],
	guard: string | undefined,
) {
	const byId = new Map<string, string>();
	let toolRequests = 0;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			// The host probes new ports with GET requests; omp only posts.
			if (req.method !== "POST")
				return new Response("not found", { status: 404 });
			const body = (await req.json()) as {
				messages?: { role: string; content?: unknown; tool_call_id?: string }[];
				tools?: unknown[];
			};
			// A request without tools is omp's title call.
			if (!body.tools?.length)
				return sse({ role: "assistant", content: "done" }, "stop");
			toolRequests++;
			for (const m of body.messages ?? []) {
				if (m.role !== "tool" || !m.tool_call_id) continue;
				byId.set(
					m.tool_call_id,
					typeof m.content === "string" ? m.content : JSON.stringify(m.content),
				);
			}
			const call = calls[byId.size];
			if (!call) return sse({ role: "assistant", content: "done" }, "stop");
			const toolCall = {
				index: 0,
				id: `call_${byId.size}`,
				type: "function",
				function: { name: call.name, arguments: JSON.stringify(call.args) },
			};
			return sse({ role: "assistant", tool_calls: [toolCall] }, "tool_calls");
		},
	});
	try {
		const home = join(fx.root, "home");
		const agent = join(home, ".omp", "agent");
		mkdirSync(agent, { recursive: true });
		writeFileSync(
			join(agent, "models.yml"),
			Bun.YAML.stringify({
				providers: {
					fake: {
						baseUrl: `http://127.0.0.1:${server.port}/v1`,
						api: "openai-completions",
						apiKey: "k",
						models: [
							{
								id: "fake-model",
								name: "Fake",
								contextWindow: 100000,
								maxTokens: 4000,
							},
						],
					},
				},
			}),
		);
		const overlay = join(fx.root, "check-guard.yml");
		writeFileSync(overlay, checkGuardYaml([fx.other, fx.spaced]));
		const args = buildOmpArgs({
			sessionDir: join(fx.root, "sessions"),
			extensionPath: null,
			resumeId: null,
			tools: "read,grep,glob",
			config: join(import.meta.dir, "check.yml"),
			guardConfig: overlay,
			guardExtension: guard,
			model: "fake/fake-model",
		});
		const env: Record<string, string | undefined> = {
			...process.env,
			HOME: home,
			USERPROFILE: home,
		};
		delete env.PI_CODING_AGENT_DIR;
		const proc = Bun.spawn(["omp", ...args], {
			cwd: fx.own,
			env,
			stdin: new Response("go\n"),
			stdout: "pipe",
			stderr: "pipe",
			timeout: TIMEOUT_MS - 10_000,
		});
		const [, stderr, code] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		const results = calls.map((_, i) => byId.get(`call_${i}`) ?? "(no result)");
		return { results, toolRequests, code, stderr };
	} finally {
		server.stop(true);
	}
}

ompTest(
	"the guard refuses every call that reaches a closed folder and allows the in-tree calls",
	async () => {
		const fx = fixture();
		try {
			const absX = join(fx.other, "x.ts");
			const refused: Call[] = [
				...[";", ",", " "].flatMap((d) =>
					[absX, "../other/x.ts", "../other/x.ts:1-5", "via-link.ts"].map(
						(closed): Call => ({
							name: "read",
							args: { path: `README.md${d}${closed}` },
						}),
					),
				),
				...[
					"README.md\n../other/x.ts",
					'README.md;"../other/x.ts"',
					`README.md;${join(fx.spaced, "y.ts")}`,
					`file://${absX}`,
					"link.db:tasks",
					"README.md;link.db:tasks",
					"link.tar:member.txt",
					"deep-link.ts",
					"deep.tar:member.txt",
				].map((path): Call => ({ name: "read", args: { path } })),
				{
					name: "grep",
					args: { pattern: "MARK", path: "link.tar:member.txt" },
				},
				{ name: "grep", args: { pattern: "MARK", path: `README.md;${absX}` } },
				{ name: "glob", args: { path: "../*/*.ts" } },
				{ name: "glob", args: { path: "../{other,own}/*" } },
				{ name: "glob", args: { path: "README.md;../*/x.ts" } },
				{ name: "glob", args: { pattern: "*.ts", path: "../other" } },
			];
			const allowed: { call: Call; holds: string[] }[] = [
				{
					call: { name: "read", args: { path: "README.md;todo.md" } },
					holds: ["OWN-README-BODY", "OWN-TODO-BODY"],
				},
				{
					call: { name: "read", args: { path: "my notes.md" } },
					holds: ["OWN-NOTES-BODY"],
				},
				{
					call: { name: "read", args: { path: "README.md,todo.md:1-1" } },
					holds: ["OWN-README-BODY", "OWN-TODO-BODY"],
				},
				{
					call: {
						name: "grep",
						args: { pattern: "readme", path: "README.md" },
					},
					holds: ["OWN-README-BODY"],
				},
				{
					call: { name: "glob", args: { path: "*.md" } },
					holds: ["README.md", "todo.md", "my notes.md"],
				},
				{
					call: { name: "glob", args: { path: "sub/*" } },
					holds: ["inner.txt"],
				},
			];

			const run = await runOmp(
				fx,
				[...refused, ...allowed.map((a) => a.call)],
				GUARD,
			);

			const wrong = [
				...refused.flatMap((call, i) => {
					const result = run.results[i]!;
					const ok =
						REFUSAL.test(result) && !CLOSED.some((s) => result.includes(s));
					return ok ? [] : [{ want: "refused", call, result }];
				}),
				...allowed.flatMap(({ call, holds }, i) => {
					const result = run.results[refused.length + i]!;
					const ok =
						!REFUSAL.test(result) && holds.every((s) => result.includes(s));
					return ok ? [] : [{ want: "allowed", call, result }];
				}),
			];
			expect(wrong, run.stderr).toEqual([]);
			expect(run.code, run.stderr).toBe(0);
		} finally {
			rmSync(fx.root, { recursive: true, force: true });
		}
	},
	TIMEOUT_MS,
);

ompTest(
	"control: without the guard extension omp's own gate leaks the closed folder",
	async () => {
		const fx = fixture();
		try {
			const leaks: { call: Call; shows: string }[] = [
				{
					call: { name: "read", args: { path: "README.md;../other/x.ts" } },
					shows: X,
				},
				{
					call: { name: "read", args: { path: "link.tar:member.txt" } },
					shows: MEMBER,
				},
				{ call: { name: "read", args: { path: "deep-link.ts" } }, shows: X },
				{ call: { name: "glob", args: { path: "../*/*.ts" } }, shows: "x.ts" },
			];

			const run = await runOmp(
				fx,
				leaks.map((l) => l.call),
				undefined,
			);

			const held = leaks.flatMap(({ call, shows }, i) =>
				run.results[i]!.includes(shows)
					? []
					: [{ call, result: run.results[i] }],
			);
			expect(held, run.stderr).toEqual([]);
		} finally {
			rmSync(fx.root, { recursive: true, force: true });
		}
	},
	TIMEOUT_MS,
);

ompTest(
	"a guard extension that fails to load ends the run before the model gets a tool",
	async () => {
		const fx = fixture();
		try {
			const broken = join(fx.root, "broken-guard.ts");
			writeFileSync(
				broken,
				'export default function () {\n\tthrow new Error("broken guard");\n}\n',
			);

			const run = await runOmp(
				fx,
				[{ name: "read", args: { path: "README.md" } }],
				broken,
			);

			expect(run.stderr).toContain("broken guard");
			expect(run.code).not.toBe(0);
			expect(run.toolRequests).toBe(0);
		} finally {
			rmSync(fx.root, { recursive: true, force: true });
		}
	},
	TIMEOUT_MS,
);

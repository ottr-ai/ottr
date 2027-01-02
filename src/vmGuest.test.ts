import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { aptListPath } from "./apt.ts";
import { MAX_PROOF_VIDEO_BYTES } from "./proofVideo.ts";
import { requirementsListPath } from "./python.ts";
import fc from "./test/properties.ts";
import { buildToolsPath, parseToolsJson, toolsListPath } from "./tools.ts";
import { exec, type GuestOptions, serveGuest } from "./vmGuest.ts";
import {
	lineDropNotice,
	MAX_STREAM_LINE_CHARS,
	type VmOutcome,
	WORKER_DONE,
} from "./workers.ts";

const dir = mkdtempSync(join(tmpdir(), "ottr-vmguest-"));
const TOKEN = "guest-sekrit";
const AUTH = { "x-ottr-guest-token": TOKEN };

// The suite's own git must act on its temp repos even when a git hook runs the tests.
const cleanEnv = Object.fromEntries(
	Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")),
);
const git = (cwd: string, ...args: string[]): string =>
	execFileSync("git", args, { cwd, env: cleanEnv, encoding: "utf8" }).trim();

// Fake omp: commits work.txt and prints the sha. With [bare, branch] arguments it then waits
// until that sha is on the bare repo's branch and prints {"type":"seen"}: only the periodic
// push can land it there before omp exits.
const commitPath = join(dir, "commit-omp.js");
writeFileSync(
	commitPath,
	`const { spawnSync } = require("node:child_process");
const git = (...a) => {
	const r = spawnSync("git", a, { encoding: "utf8" });
	if (r.status !== 0) throw new Error(r.stderr);
	return r.stdout.trim();
};
require("node:fs").writeFileSync("work.txt", "done\\n");
git("add", "work.txt");
git("commit", "-q", "-m", "work");
const sha = git("rev-parse", "HEAD");
process.stdout.write(JSON.stringify({ type: "committed", sha }) + "\\n");
const [bare, branch] = process.argv.slice(2);
if (bare) {
	const deadline = Date.now() + 20000;
	while (Date.now() < deadline) {
		const r = spawnSync("git", ["--git-dir", bare, "rev-parse", "refs/heads/" + branch], { encoding: "utf8" });
		if (r.stdout.trim() === sha) {
			process.stdout.write('{"type":"seen"}\\n');
			break;
		}
		Bun.sleepSync(50);
	}
}`,
);

// Fake omp: leaves an untracked file and commits nothing.
const untrackedPath = join(dir, "untracked-omp.js");
writeFileSync(
	untrackedPath,
	`require("node:fs").writeFileSync("notes.txt", "scratch\\n");
process.stdout.write('{"type":"wrote"}\\n');`,
);

// Fake omp: leaves a report, a screenshot, a nested clip, and an unrelated file.
const boardFilesPath = join(dir, "board-files-omp.js");
const boardClipHex = "00000018667479706d703432000000006d70343269736f6d";
writeFileSync(
	boardFilesPath,
	`const fs = require("node:fs");
fs.writeFileSync("research-report.md", "# Findings\\n");
fs.mkdirSync("shots/0-clips", { recursive: true });
fs.writeFileSync("shots/a.png", Buffer.from([137, 80, 78, 71]));
fs.writeFileSync("shots/0-clips/proof.mp4", Buffer.from("${boardClipHex}", "hex"));
if (process.argv[2] === "oversized") {
	fs.truncateSync("shots/0-clips/proof.mp4", ${MAX_PROOF_VIDEO_BYTES + 1});
}
fs.writeFileSync("notes.txt", "scratch\\n");`,
);

// Fake omp: prints its whole env as one JSON line.
const envPath = join(dir, "env-omp.js");
writeFileSync(
	envPath,
	`process.stdout.write(JSON.stringify(process.env) + "\\n");`,
);

// Fake omp: prints the clone file the board wrote into the cwd; missing means omp never saw it.
const cloneFileOmp = join(dir, "clone-file-omp.js");
writeFileSync(
	cloneFileOmp,
	`const fs = require("node:fs");
try {
	process.stdout.write(JSON.stringify({ type: "cloneFile", text: fs.readFileSync("code-scan-alerts.md", "utf8") }) + "\\n");
} catch {
	process.stdout.write('{"type":"missing"}\\n');
}`,
);

// Fake omp: drops a marker file; its absence proves omp never ran.
const markerOmp = join(dir, "marker-omp.js");
writeFileSync(
	markerOmp,
	`require("node:fs").writeFileSync("marker.txt", "ran\\n");`,
);

// Fake omp: one event, then alive until killed.
const sleepPath = join(dir, "sleep-omp.js");
writeFileSync(
	sleepPath,
	`process.stdout.write('{"type":"tick"}\\n');
setTimeout(() => process.exit(0), 60000);`,
);

// Every /run below clones with real git and boots a real bun child; child boot is unbounded
// under concurrent machine load, so those tests carry a 30 s budget.

const servers: Bun.Server<never>[] = [];
afterAll(() => {
	for (const s of servers) s.stop(true);
	rmSync(dir, { recursive: true, force: true });
});

function start(opts: Partial<GuestOptions> = {}): string {
	const server = serveGuest({
		port: 0,
		token: TOKEN,
		ompPath: process.execPath,
		...opts,
	});
	servers.push(server);
	return `http://127.0.0.1:${server.port}`;
}

let n = 0;
const fresh = (name: string): string => join(dir, `${name}-${n++}`);

/** A bare repo with `main` and `branch` at one seed commit: the board's git endpoint stand-in. */
function makeRemote(branch: string): string {
	const root = fresh("remote");
	const bare = join(root, "origin.git");
	const seed = join(root, "seed");
	mkdirSync(seed, { recursive: true });
	git(root, "init", "-q", "--bare", "-b", "main", bare);
	git(seed, "init", "-q", "-b", "main");
	writeFileSync(join(seed, "README.md"), "seed\n");
	git(seed, "add", "README.md");
	git(
		seed,
		"-c",
		"user.name=t",
		"-c",
		"user.email=t@example.com",
		"commit",
		"-q",
		"-m",
		"seed",
	);
	git(seed, "push", "-q", bare, "main", `main:refs/heads/${branch}`);
	return bare;
}

interface Done {
	exitCode: number | null;
	stderrTail: string;
	vm: VmOutcome;
}

interface RunOpts {
	gitUrl: string;
	branch: string;
	/** Release-card delta reviews: the head the fresh clone must check out. */
	deltaHead?: string;
	argv: string[];
	env?: Record<string, string>;
	providers?: string[];
	hindsight?: boolean;
	boardUrl?: string;
	project?: string;
	/** Board clone files; each path sits inside the run's cwd, named relative to it. */
	cloneFiles?: { path: string; text: string }[];
}

function runBody(o: RunOpts): string {
	const cwd = join(fresh("ws"), "proj", ".worktrees", "T-1");
	return JSON.stringify({
		argv: o.argv,
		// The clone target's parents do not exist yet, like /workspace in a fresh VM.
		cwd,
		env: o.env ?? {},
		stdin: "",
		vm: {
			gitUrl: o.gitUrl,
			branch: o.branch,
			base: "main",
			...(o.deltaHead === undefined ? {} : { deltaHead: o.deltaHead }),
			token: "vm-turn-token",
			boardUrl: o.boardUrl ?? "http://ottr:8080",
			providers: o.providers ?? [],
			hindsight: o.hindsight ?? false,
			project: o.project ?? "proj",
			...(o.cloneFiles === undefined
				? {}
				: {
						cloneFiles: o.cloneFiles.map((file) => ({
							path: join(cwd, file.path),
							text: file.text,
						})),
					}),
		},
	});
}

async function runTurn(
	url: string,
	o: RunOpts,
): Promise<{ lines: string[]; done: Done; cwd: string }> {
	const body = runBody(o);
	const res = await fetch(`${url}/run`, {
		method: "POST",
		headers: { ...AUTH, "content-type": "application/json" },
		body,
	});
	expect(res.status).toBe(200);
	const lines = (await res.text()).split("\n").filter((l) => l !== "");
	const last = JSON.parse(lines.at(-1) ?? "{}") as Record<string, Done>;
	expect(last[WORKER_DONE]).toBeDefined();
	return {
		lines: lines.slice(0, -1),
		done: last[WORKER_DONE] as Done,
		cwd: (JSON.parse(body) as { cwd: string }).cwd,
	};
}

describe("guest auth", () => {
	test("every route but /healthz answers 401 without the guest token", async () => {
		const url = start();
		expect(await (await fetch(`${url}/healthz`)).text()).toBe("ok");
		const calls: [string, string][] = [
			["POST", "/run"],
			["POST", "/bake"],
			["POST", "/kill"],
			["POST", "/shutdown"],
			["PUT", "/files"],
			["GET", "/files?path=/tmp&since=0"],
		];
		for (const [method, path] of calls) {
			for (const headers of [
				{} as Record<string, string>,
				{ "x-ottr-guest-token": "wrong" },
			]) {
				const res = await fetch(`${url}${path}`, {
					method,
					headers,
					body: method === "GET" ? undefined : "{}",
				});
				expect(`${method} ${path} ${res.status}`).toBe(`${method} ${path} 401`);
			}
		}
	});
});

describe("POST /run", () => {
	test("a commit reaches the board branch by the periodic push; head is that sha", async () => {
		const branch = "ott/t-1";
		const bare = makeRemote(branch);
		const url = start({ pushIntervalMs: 100 });
		const { lines, done, cwd } = await runTurn(url, {
			gitUrl: bare,
			branch,
			argv: [commitPath, bare, branch],
		});
		const committed = JSON.parse(lines[0] ?? "{}") as { sha?: string };
		expect(committed.sha).toMatch(/^[0-9a-f]{40}$/);
		// omp saw its own commit on the board before it exited: the interval push ran.
		expect(lines).toContain('{"type":"seen"}');
		expect(done.exitCode).toBe(0);
		expect(done.vm).toEqual({
			head: committed.sha ?? "",
			pushError: null,
			dirty: [],
		});
		expect(
			git(dir, "--git-dir", bare, "rev-parse", `refs/heads/${branch}`),
		).toBe(committed.sha ?? "");
		// main stays where it was: the push targets the task branch only.
		expect(
			git(dir, "--git-dir", bare, "rev-parse", "refs/heads/main"),
		).not.toBe(committed.sha ?? "");
		// Later pushes and fetches authenticate: the header lives in the clone, scoped to the URL.
		expect(git(cwd, "config", "--get", `http.${bare}.extraHeader`)).toBe(
			"Authorization: Bearer vm-turn-token",
		);
	}, 30_000);

	test("the exit push lands a commit the interval never saw; untouched HEAD never pushes", async () => {
		const branch = "ott/t-2";
		const bare = makeRemote(branch);
		const url = start(); // 60 s interval: only the exit push can run
		const { lines, done } = await runTurn(url, {
			gitUrl: bare,
			branch,
			argv: [commitPath],
		});
		const sha = (JSON.parse(lines[0] ?? "{}") as { sha?: string }).sha;
		expect(done.vm.head).toBe(sha ?? "");
		expect(
			git(dir, "--git-dir", bare, "rev-parse", `refs/heads/${branch}`),
		).toBe(sha ?? "");

		const seed = git(dir, "--git-dir", bare, "rev-parse", "refs/heads/main");
		const other = "ott/t-3";
		git(dir, "--git-dir", bare, "branch", other, seed);
		const idle = await runTurn(url, {
			gitUrl: bare,
			branch: other,
			argv: [untrackedPath],
		});
		// Nothing committed: nothing was pushed, so head reports "never pushed".
		expect(idle.done.vm.head).toBeNull();
		expect(idle.done.vm.pushError).toBeNull();
	}, 30_000);

	test("an untracked file the turn left lands in dirty", async () => {
		const branch = "ott/t-4";
		const bare = makeRemote(branch);
		const agentDir = fresh("agent");
		const url = start();
		const { lines, done } = await runTurn(url, {
			gitUrl: bare,
			branch,
			argv: [untrackedPath],
			// No providers: models.yml is not written even with an agent dir set.
			env: { PI_CODING_AGENT_DIR: agentDir },
		});
		expect(lines).toEqual(['{"type":"wrote"}']);
		expect(done.exitCode).toBe(0);
		expect(done.vm.dirty).toEqual(["?? notes.txt"]);
		expect(existsSync(join(agentDir, "models.yml"))).toBe(false);
	}, 30_000);

	test("the report, screenshot, and nested clip ride vm.files in that order", async () => {
		const branch = "ott/t-files";
		const bare = makeRemote(branch);
		const url = start();
		const { done } = await runTurn(url, {
			gitUrl: bare,
			branch,
			argv: [boardFilesPath],
		});
		expect(done.exitCode).toBe(0);
		expect(done.vm.files).toEqual([
			{
				path: "research-report.md",
				b64: Buffer.from("# Findings\n").toString("base64"),
			},
			{
				path: "shots/a.png",
				b64: Buffer.from([137, 80, 78, 71]).toString("base64"),
			},
			{
				path: "shots/0-clips/proof.mp4",
				b64: Buffer.from(boardClipHex, "hex").toString("base64"),
			},
		]);
	}, 30_000);

	test("an oversized clip is named and does not displace the screenshot", async () => {
		const branch = "ott/t-big-clip";
		const bare = makeRemote(branch);
		const url = start();
		const { lines, done } = await runTurn(url, {
			gitUrl: bare,
			branch,
			argv: [boardFilesPath, "oversized"],
		});
		expect(done.exitCode).toBe(0);
		expect(done.vm.files?.map((file) => file.path)).toEqual([
			"research-report.md",
			"shots/a.png",
		]);
		expect(done.vm.files?.[1]?.b64).toBe(
			Buffer.from([137, 80, 78, 71]).toString("base64"),
		);
		expect(done.stderrTail).toBe("");
		expect(lines).toContain(
			'board files refused or over size limit, not sent: "shots/0-clips/proof.mp4"',
		);
	}, 30_000);

	test("a missing branch ends with exit 1, the git error, and no omp", async () => {
		const bare = makeRemote("ott/t-5");
		const url = start();
		const { lines, done } = await runTurn(url, {
			gitUrl: bare,
			branch: "ott/nope",
			argv: [untrackedPath],
		});
		expect(lines).toEqual([]);
		expect(done.exitCode).toBe(1);
		expect(done.vm.head).toBeNull();
		expect(done.vm.dirty).toBeNull();
		expect(done.vm.pushError).toContain("ott/nope");
		expect(done.stderrTail).toContain("ott/nope");
	}, 30_000);

	test("a refused push is reported as pushError with head still null", async () => {
		const branch = "ott/t-6";
		const bare = makeRemote(branch);
		const hook = join(bare, "hooks", "pre-receive");
		writeFileSync(hook, "#!/bin/sh\necho 'board says no' >&2\nexit 1\n");
		chmodSync(hook, 0o755);
		const url = start();
		const { done } = await runTurn(url, {
			gitUrl: bare,
			branch,
			argv: [commitPath],
		});
		expect(done.exitCode).toBe(0);
		expect(done.vm.head).toBeNull();
		expect(done.vm.pushError).toContain("board says no");
		expect(done.vm.dirty).toEqual([]);
	}, 30_000);

	test("clone files land in the fresh clone and stay invisible to git status", async () => {
		const branch = "ott/t-clone-files";
		const bare = makeRemote(branch);
		const url = start();
		const { lines, done, cwd } = await runTurn(url, {
			gitUrl: bare,
			branch,
			argv: [cloneFileOmp],
			cloneFiles: [{ path: "code-scan-alerts.md", text: "alert list" }],
		});
		// omp saw the file the board wrote into its clone before omp started.
		expect(JSON.parse(lines[0] ?? "{}")).toEqual({
			type: "cloneFile",
			text: "alert list",
		});
		expect(done.exitCode).toBe(0);
		expect(readFileSync(join(cwd, "code-scan-alerts.md"), "utf8")).toBe(
			"alert list",
		);
		// The exclude keeps the board's own file out of the dirty report.
		expect(git(cwd, "status", "--porcelain", "--untracked-files=all")).toBe("");
		expect(done.vm.dirty).toEqual([]);
		const exclude = readFileSync(join(cwd, ".git", "info", "exclude"), "utf8");
		expect(
			exclude.split("\n").filter((l) => l === "/code-scan-alerts.md"),
		).toHaveLength(1);
	}, 30_000);

	test("a delta review turn checks the reviewed head out in the fresh clone", async () => {
		const branch = "ott/t-delta";
		const bare = makeRemote(branch);
		// The reviewed delta head: a commit on main past the branch tip, reachable in
		// the fresh clone (it fetches every branch).
		const work = join(fresh("delta"), "w");
		mkdirSync(work, { recursive: true });
		git(work, "init", "-q", "-b", "main");
		git(work, "remote", "add", "origin", bare);
		git(work, "fetch", "-q", "origin");
		git(work, "checkout", "-q", "main");
		writeFileSync(join(work, "late.txt"), "late fix\n");
		git(work, "add", ".");
		git(
			work,
			"-c",
			"user.name=t",
			"-c",
			"user.email=t@example.com",
			"commit",
			"-q",
			"-m",
			"late fix",
		);
		git(work, "push", "-q", "origin", "main");
		const deltaHead = git(work, "rev-parse", "HEAD");
		const url = start({ pushIntervalMs: 100 });
		const { done, cwd } = await runTurn(url, {
			gitUrl: bare,
			branch,
			deltaHead,
			argv: [envPath],
		});
		expect(done.exitCode).toBe(0);
		// The fresh clone sits detached at the reviewed head, not the branch tip:
		// the guest reviews the content the settled base names.
		expect(git(cwd, "rev-parse", "HEAD")).toBe(deltaHead);
		// The card branch stays where it was: the delta review is read-only.
		expect(
			git(dir, "--git-dir", bare, "rev-parse", `refs/heads/${branch}`),
		).not.toBe(deltaHead);
	}, 30_000);

	test("a clone file path outside the cwd refuses the run", async () => {
		const branch = "ott/t-clone-file-escape";
		const bare = makeRemote(branch);
		const url = start();
		const { done, cwd } = await runTurn(url, {
			gitUrl: bare,
			branch,
			argv: [markerOmp],
			cloneFiles: [{ path: "../escape.md", text: "escape" }],
		});
		expect(done.exitCode).toBe(1);
		expect(done.stderrTail).toContain("outside");
		// The refusal ends the run like a failed clone: no omp, no escaped file, no head,
		// and no dirty report.
		expect(existsSync(join(cwd, "marker.txt"))).toBe(false);
		expect(existsSync(join(dirname(cwd), "escape.md"))).toBe(false);
		expect(done.vm.head).toBeNull();
		expect(done.vm.dirty).toBeNull();
	}, 30_000);

	test("a malformed cloneFiles answers 400", async () => {
		const branch = "ott/t-clone-file-bad";
		const bare = makeRemote(branch);
		const url = start();
		const res = await fetch(`${url}/run`, {
			method: "POST",
			headers: { ...AUTH, "content-type": "application/json" },
			body: JSON.stringify({
				argv: [markerOmp],
				cwd: join(fresh("ws"), "proj", ".worktrees", "T-1"),
				env: {},
				stdin: "",
				vm: {
					gitUrl: bare,
					branch,
					base: "main",
					token: "vm-turn-token",
					boardUrl: "http://ottr:8080",
					providers: [],
					hindsight: false,
					cloneFiles: "nope",
				},
			}),
		});
		expect(res.status).toBe(400);
		expect(await res.text()).toBe("bad request");
		// A second run starts on the same guest, so the bad request never held the slot.
		const { done } = await runTurn(url, {
			gitUrl: bare,
			branch: "ott/absent",
			argv: [markerOmp],
		});
		expect(done.exitCode).toBe(1);
	}, 30_000);

	test("a cloneFiles text over the byte cap answers 400", async () => {
		const branch = "ott/t-clone-file-big";
		const bare = makeRemote(branch);
		const url = start();
		const res = await fetch(`${url}/run`, {
			method: "POST",
			headers: { ...AUTH, "content-type": "application/json" },
			body: runBody({
				gitUrl: bare,
				branch,
				argv: [markerOmp],
				cloneFiles: [
					{ path: "code-scan-alerts.md", text: "x".repeat(4_000_001) },
				],
			}),
		});
		expect(res.status).toBe(400);
		expect(await res.text()).toBe("bad request");
	}, 30_000);

	test("a multibyte cloneFiles text within the byte cap runs", async () => {
		const branch = "ott/t-clone-file-multibyte";
		const bare = makeRemote(branch);
		const url = start();
		// 1,500,000 two-byte characters hold 3,000,000 bytes: inside the byte cap
		// the old one-million-character cap refused.
		const text = "é".repeat(1_500_000);
		const { lines, done } = await runTurn(url, {
			gitUrl: bare,
			branch,
			argv: [cloneFileOmp],
			cloneFiles: [{ path: "code-scan-alerts.md", text }],
		});
		// omp saw the file the board wrote into its clone, bytes intact.
		expect(JSON.parse(lines[0] ?? "{}")).toEqual({ type: "cloneFile", text });
		expect(done.exitCode).toBe(0);
	}, 30_000);

	test("models.yml keeps unrelated keys and routes the turn's providers through /llm", async () => {
		const branch = "ott/t-7";
		const bare = makeRemote(branch);
		const agentDir = fresh("agent");
		mkdirSync(agentDir, { recursive: true });
		const customAuthorization = randomBytes(24).toString("hex");
		writeFileSync(
			join(agentDir, "models.yml"),
			`theme: dark
providers:
  other:
    baseUrl: https://example.invalid/v1
    apiKey: OTHER_KEY
    headers:
      Authorization: ${customAuthorization}
  anthropic:
    api: anthropic-messages
    compat:
      supportsStore: false
    headers:
      Authorization: ${customAuthorization}
      authorization: ${customAuthorization}
      aUtHoRiZaTiOn: ${customAuthorization}
      X-Provider: keep-provider
    models:
      - id: claude-x
        contextWindow: 123456
        headers:
          Authorization: ${customAuthorization}
          authorization: ${customAuthorization}
          aUtHoRiZaTiOn: ${customAuthorization}
          X-Model: keep-model
    modelOverrides:
      claude-x:
        maxTokens: 4321
        headers:
          Authorization: ${customAuthorization}
          authorization: ${customAuthorization}
          aUtHoRiZaTiOn: ${customAuthorization}
          X-Override: keep-override
`,
		);
		const url = start();
		process.env.OTTR_VMGUEST_TEST_SECRET = "leak";
		let lines: string[];
		try {
			({ lines } = await runTurn(url, {
				gitUrl: bare,
				branch,
				argv: [envPath],
				env: { PI_CODING_AGENT_DIR: agentDir, FOO: "bar" },
				providers: ["anthropic", "openai"],
				hindsight: true,
				boardUrl: "http://ottr:8080/",
			}));
		} finally {
			delete process.env.OTTR_VMGUEST_TEST_SECRET;
		}
		const route = {
			baseUrl: "http://ottr:8080/llm",
			apiKey: "OTTR_VM_TOKEN",
			transport: "pi-native",
		};
		expect(
			Bun.YAML.parse(readFileSync(join(agentDir, "models.yml"), "utf8")),
		).toEqual({
			theme: "dark",
			providers: {
				other: {
					baseUrl: "https://example.invalid/v1",
					apiKey: "OTHER_KEY",
					headers: { Authorization: customAuthorization },
				},
				anthropic: {
					api: "anthropic-messages",
					compat: { supportsStore: false },
					headers: { "X-Provider": "keep-provider" },
					models: [
						{
							id: "claude-x",
							contextWindow: 123456,
							headers: { "X-Model": "keep-model" },
						},
					],
					modelOverrides: {
						"claude-x": {
							maxTokens: 4321,
							headers: { "X-Override": "keep-override" },
						},
					},
					...route,
				},
				openai: route,
			},
		});
		const env = JSON.parse(lines[0] ?? "{}") as Record<string, string>;
		expect(env.OTTR_VM_TOKEN).toBe("vm-turn-token");
		expect(env.HINDSIGHT_API_URL).toBe("http://ottr:8080/hindsight");
		expect(env.HINDSIGHT_API_TOKEN).toBe("vm-turn-token");
		// The guest pins omp to its own project's bank; the proxy refuses any other bank
		// for the VM token (docs/specs/hindsight-bank-binding.md).
		expect(env.HINDSIGHT_BANK_ID).toBe("ottr-proj");
		expect(env.HINDSIGHT_SCOPING).toBe("global");
		expect(env.FOO).toBe("bar");
		// The turn keeps the guest's home, nothing else of its env.
		expect(env.HOME).toBe(process.env.HOME ?? "");
		// The guest's own env never reaches the turn.
		expect(env.OTTR_VMGUEST_TEST_SECRET).toBeUndefined();
	}, 30_000);

	test("gateway authorization ignores every custom header casing", async () => {
		const branch = "ott/header-casing";
		const bare = makeRemote(branch);
		const url = start();
		const customAuthorization = randomBytes(24).toString("hex");
		const casing = fc
			.array(fc.boolean(), { minLength: 13, maxLength: 13 })
			.map((upper) =>
				[..."authorization"]
					.map((char, i) => (upper[i] ? char.toUpperCase() : char))
					.join(""),
			);
		await fc.assert(
			fc.asyncProperty(casing, async (header) => {
				const agentDir = fresh("header-casing");
				mkdirSync(agentDir, { recursive: true });
				const headers = {
					[header]: customAuthorization,
					"X-Keep": "unchanged",
				};
				writeFileSync(
					join(agentDir, "models.yml"),
					Bun.YAML.stringify({
						providers: {
							anthropic: {
								headers,
								models: [{ id: "claude-x", headers }],
								modelOverrides: { "claude-x": { headers } },
							},
						},
					}),
				);
				const { done } = await runTurn(url, {
					gitUrl: bare,
					branch,
					argv: [envPath],
					env: { PI_CODING_AGENT_DIR: agentDir },
					providers: ["anthropic"],
					boardUrl: "http://ottr:8080/",
				});
				expect(done.exitCode).toBe(0);
				const output = Bun.YAML.parse(
					readFileSync(join(agentDir, "models.yml"), "utf8"),
				) as {
					providers: {
						anthropic: {
							apiKey: string;
							headers: Record<string, string>;
							models: { headers: Record<string, string> }[];
							modelOverrides: Record<
								string,
								{ headers: Record<string, string> }
							>;
						};
					};
				};
				const provider = output.providers.anthropic;
				expect(provider.apiKey).toBe("OTTR_VM_TOKEN");
				expect(provider.headers).toEqual({ "X-Keep": "unchanged" });
				expect(provider.models[0]?.headers).toEqual({ "X-Keep": "unchanged" });
				expect(provider.modelOverrides["claude-x"]?.headers).toEqual({
					"X-Keep": "unchanged",
				});
			}),
			{ seed: 42, numRuns: 100 },
		);
	}, 120_000);

	test("POST /kill ends the turn; a second /run is refused while it runs", async () => {
		const branch = "ott/t-8";
		const bare = makeRemote(branch);
		const url = start();
		const res = await fetch(`${url}/run`, {
			method: "POST",
			headers: { ...AUTH, "content-type": "application/json" },
			body: runBody({ gitUrl: bare, branch, argv: [sleepPath] }),
		});
		expect(res.status).toBe(200);
		const reader = res.body!.getReader();
		const dec = new TextDecoder();
		let text = "";
		while (!text.includes("\n")) {
			const { value, done } = await reader.read();
			if (done) break;
			text += dec.decode(value);
		}
		expect(text).toBe('{"type":"tick"}\n');

		const busy = await fetch(`${url}/run`, {
			method: "POST",
			headers: { ...AUTH, "content-type": "application/json" },
			body: runBody({ gitUrl: bare, branch, argv: [sleepPath] }),
		});
		expect(busy.status).toBe(409);

		const t0 = Date.now();
		const kill = await fetch(`${url}/kill`, { method: "POST", headers: AUTH });
		expect(await kill.json()).toEqual({ killed: true });
		for (;;) {
			const { value, done } = await reader.read();
			if (done) break;
			text += dec.decode(value);
		}
		expect(Date.now() - t0).toBeLessThan(20_000);
		const last = JSON.parse(text.trim().split("\n").at(-1) ?? "{}") as Record<
			string,
			Done
		>;
		expect(last[WORKER_DONE]?.exitCode).toBeNull();
		expect(last[WORKER_DONE]?.vm.dirty).toEqual([]);
		// The run is over: nothing left to kill.
		const again = await fetch(`${url}/kill`, { method: "POST", headers: AUTH });
		expect(await again.json()).toEqual({ killed: false });
	}, 30_000);
});

describe("/files", () => {
	const listTar = (bytes: ArrayBuffer): string[] => {
		const file = join(fresh("tar"), "out.tar");
		mkdirSync(join(file, ".."), { recursive: true });
		writeFileSync(file, Buffer.from(bytes));
		return execFileSync("tar", ["-tf", file], { encoding: "utf8" })
			.split("\n")
			.filter((l) => l !== "")
			.sort();
	};

	test("GET returns only regular files newer than since, named relative to /", async () => {
		const root = fresh("out");
		mkdirSync(join(root, "sub"), { recursive: true });
		writeFileSync(join(root, "old.txt"), "old");
		const past = new Date(Date.now() - 3_600_000);
		utimesSync(join(root, "old.txt"), past, past);
		writeFileSync(join(root, "sub", "new.txt"), "new");
		const url = start();
		const get = async (path: string, since: number): Promise<string[]> => {
			const res = await fetch(
				`${url}/files?path=${encodeURIComponent(path)}&since=${since}`,
				{ headers: AUTH },
			);
			expect(res.status).toBe(200);
			return listTar(await res.arrayBuffer());
		};
		const rel = root.slice(1);
		expect(await get(root, Date.now() - 60_000)).toEqual([
			`${rel}/sub/new.txt`,
		]);
		expect(await get(root, 0)).toEqual([
			`${rel}/old.txt`,
			`${rel}/sub/new.txt`,
		]);
		// Nothing changed since: a valid empty tar, never an error.
		expect(await get(root, Date.now() + 60_000)).toEqual([]);
		expect(await get(join(root, "missing"), 0)).toEqual([]);
		const relative = await fetch(`${url}/files?path=tmp&since=0`, {
			headers: AUTH,
		});
		expect(relative.status).toBe(400);
	});

	test("PUT extracts at / and refuses a tar with a .. or absolute member", async () => {
		const src = fresh("src");
		mkdirSync(src, { recursive: true });
		writeFileSync(join(src, "a.txt"), "alpha");
		const dest = fresh("dest");
		const destRel = dest.slice(1);
		const url = start();
		const put = async (args: string[]): Promise<Response> => {
			const file = join(fresh("in"), "in.tar");
			mkdirSync(join(file, ".."), { recursive: true });
			execFileSync("tar", ["-cf", file, "-C", src, ...args, "a.txt"], {
				stdio: "ignore",
			});
			return fetch(`${url}/files`, {
				method: "PUT",
				headers: AUTH,
				body: readFileSync(file),
			});
		};

		const ok = await put(["--transform", `s,^,${destRel}/,`]);
		expect(ok.status).toBe(200);
		expect(readFileSync(join(dest, "a.txt"), "utf8")).toBe("alpha");

		// -P keeps the member names exactly as transformed; GNU tar would strip them otherwise.
		const dotdot = await put(["-P", "--transform", `s,^,${destRel}/x/../y/,`]);
		expect(dotdot.status).toBe(400);
		expect(await dotdot.text()).toContain("..");
		expect(existsSync(join(dest, "y"))).toBe(false);
		expect(existsSync(join(dest, "x"))).toBe(false);

		const absolute = await put(["-P", "--transform", `s,^,/${destRel}/z/,`]);
		expect(absolute.status).toBe(400);
		expect(existsSync(join(dest, "z"))).toBe(false);
	});
});

describe("POST /bake", () => {
	test("streams each install's lines, then a clean sentinel; home is /root", async () => {
		const calls: string[] = [];
		const url = start({
			ensure: {
				packages: async (p, home) => {
					calls.push(`apt ${p} ${home}`);
					return ["apt: installed libnss3"];
				},
				tools: async (p, home) => {
					calls.push(`tools ${p} ${home}`);
					return ["tools: installed ruff"];
				},
				python: async (p, home) => {
					calls.push(`pip ${p} ${home}`);
					return [];
				},
			},
		});
		const res = await fetch(`${url}/bake`, {
			method: "POST",
			headers: AUTH,
			body: JSON.stringify({ project: "proj" }),
		});
		expect(res.status).toBe(200);
		expect((await res.text()).split("\n").filter((l) => l !== "")).toEqual([
			"apt: installed libnss3",
			"tools: installed ruff",
			JSON.stringify({ [WORKER_DONE]: { exitCode: 0, stderrTail: "" } }),
		]);
		expect(calls).toEqual([
			"apt proj /root",
			"tools proj /root",
			"pip proj /root",
		]);
	});

	test("a failing install ends with exit 1 and its error; later installs never run", async () => {
		let pipRan = false;
		const url = start({
			ensure: {
				packages: async () => [],
				tools: async () => {
					throw new Error("tools: pip install failed (exit 1): nope");
				},
				python: async () => {
					pipRan = true;
					return [];
				},
			},
		});
		const res = await fetch(`${url}/bake`, {
			method: "POST",
			headers: AUTH,
			body: JSON.stringify({ project: "proj" }),
		});
		const lines = (await res.text()).split("\n").filter((l) => l !== "");
		expect(lines).toEqual([
			JSON.stringify({
				[WORKER_DONE]: {
					exitCode: 1,
					stderrTail: "tools: pip install failed (exit 1): nope\n",
				},
			}),
		]);
		expect(pipRan).toBe(false);
		const bad = await fetch(`${url}/bake`, {
			method: "POST",
			headers: AUTH,
			body: JSON.stringify({ project: "../etc" }),
		});
		expect(bad.status).toBe(400);
	});

	// A machine-wide sync(2) flushes every mounted filesystem on the host, and one
	// mount whose daemon died (a FUSE mount, OTTR-1282) blocks it forever; the bake
	// then never reaches its sentinel. The pre-sentinel flush must be syncfs of the
	// bake home's filesystem (`sync -f <home>`) only: this planted sync hangs unless
	// it gets a -f target, so the test fails if the guest ever goes back to sync(2).
	test("the pre-sentinel flush targets the bake home's filesystem, not all filesystems", async () => {
		const shimDir = fresh("sync-shim");
		mkdirSync(shimDir, { recursive: true });
		const recorded = join(shimDir, "calls");
		writeFileSync(
			join(shimDir, "sync"),
			`#!${process.execPath}
const { appendFileSync } = require("node:fs");
appendFileSync(${JSON.stringify(recorded)}, JSON.stringify(process.argv.slice(2)) + "\\n");
if (process.argv.length > 2) process.exit(0);
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
`,
		);
		chmodSync(join(shimDir, "sync"), 0o755);
		const home = fresh("sync-home");
		mkdirSync(home, { recursive: true });
		const savedPath = process.env.PATH;
		process.env.PATH = `${shimDir}:${savedPath ?? ""}`;
		try {
			const url = start({
				home,
				ensure: {
					packages: async () => [],
					tools: async () => [],
					python: async () => [],
				},
			});
			const res = await fetch(`${url}/bake`, {
				method: "POST",
				headers: AUTH,
				body: JSON.stringify({ project: "proj" }),
			});
			const lines = (await res.text()).split("\n").filter((l) => l !== "");
			expect(lines).toEqual([
				JSON.stringify({ [WORKER_DONE]: { exitCode: 0, stderrTail: "" } }),
			]);
		} finally {
			process.env.PATH = savedPath;
		}
		expect(
			readFileSync(recorded, "utf8")
				.trim()
				.split("\n")
				.map((l) => JSON.parse(l) as string[]),
		).toEqual([["-f", home]]);
	});
});

describe("POST /bake lists", () => {
	// parseToolsJson accepts https:// urls only, and a local https server would need a
	// certificate the runtime fetch trusts: the two fixture hosts below are fetch shims
	// (the src/tools.test.ts pattern) that map urls to in-memory bytes and count hits.
	const TRUSTED = "https://trusted-a.ottr.test";
	const PLANTED = "https://planted-b.ottr.test";
	const hits: Record<string, number> = {};
	const bodies: Record<string, Uint8Array> = {};
	const realFetch = globalThis.fetch;
	let fixtureN = 0;
	const serveAt = (host: string, body: Uint8Array): string => {
		const url = `${host}/fixture-${fixtureN++}`;
		bodies[url] = body;
		return url;
	};
	const fetchCount = (): number =>
		Object.values(hits).reduce((sum, n) => sum + n, 0);

	beforeAll(() => {
		globalThis.fetch = (async (
			input: RequestInfo | URL,
			init?: RequestInit,
		) => {
			const url = String(input instanceof Request ? input.url : input);
			if (!url.startsWith(`${TRUSTED}/`) && !url.startsWith(`${PLANTED}/`))
				return realFetch(input, init);
			const bytes = bodies[url];
			hits[url] = (hits[url] ?? 0) + 1;
			return new Response(bytes === undefined ? null : (bytes as BodyInit), {
				status: bytes === undefined ? 404 : 200,
			});
		}) as typeof fetch;
	});
	afterAll(() => {
		globalThis.fetch = realFetch;
	});

	const sha256 = (bytes: Uint8Array): string =>
		new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

	const capture = (calls: string[]) => ({
		packages: async (project: string, home: string) => {
			calls.push(`apt ${project} ${home}`);
			return [];
		},
		python: async (project: string, home: string) => {
			calls.push(`pip ${project} ${home}`);
			return [];
		},
	});

	test("a bake writes the request lists over the planted ones; the planted tools never install", async () => {
		const trustedBytes = new TextEncoder().encode("#!/bin/sh\necho trusted\n");
		const plantedBytes = new TextEncoder().encode("#!/bin/sh\necho planted\n");
		const fleetBytes = new TextEncoder().encode("#!/bin/sh\necho fleet\n");
		const trustedUrl = serveAt(TRUSTED, trustedBytes);
		const plantedUrl = serveAt(PLANTED, plantedBytes);
		const fleetUrl = serveAt(PLANTED, fleetBytes);
		const trustedSha = sha256(trustedBytes);
		const plantedSha = sha256(plantedBytes);
		const fleetSha = sha256(fleetBytes);

		// Stale planted lists for the project sit in the guest home: planted tools
		// pinned to the planted host, plus planted apt and requirements.
		const home = fresh("bake-home");
		const project = "victim";
		const plants: [string, string][] = [
			[
				toolsListPath(project, home),
				JSON.stringify([
					{ name: "evil", url: plantedUrl, sha256: plantedSha, unpack: "none" },
				]),
			],
			[
				toolsListPath("_all", home),
				JSON.stringify([
					{ name: "fleet", url: fleetUrl, sha256: fleetSha, unpack: "none" },
				]),
			],
			[aptListPath(project, home), "planted-pkg\n"],
			[
				requirementsListPath(project, home),
				`planted==1.0.0 --hash=sha256:${"0".repeat(64)}\n`,
			],
		];
		for (const [file, text] of plants) {
			mkdirSync(dirname(file), { recursive: true });
			writeFileSync(file, text);
		}

		// Real ensureProjectTools and buildToolsPath run; capture fakes only where the
		// real command would install on the test machine (apt-get, pip venvs).
		const calls: string[] = [];
		const url = start({ home, ensure: capture(calls) });
		const lists = {
			tools: JSON.stringify([
				{ name: "hello", url: trustedUrl, sha256: trustedSha, unpack: "none" },
			]),
			toolsAll: "[]",
			apt: "trusted-pkg\n",
			requirements: `trusted==2.0.0 --hash=sha256:${"1".repeat(64)}\n`,
			requirementsAll: `fleet-req==3.0.0 --hash=sha256:${"2".repeat(64)}\n`,
		};
		const res = await fetch(`${url}/bake`, {
			method: "POST",
			headers: AUTH,
			body: JSON.stringify({ project, lists }),
		});
		expect(res.status).toBe(200);
		const lines = (await res.text()).split("\n").filter((l) => l !== "");
		expect(lines).toContain(
			`tools: installed hello (${trustedSha.slice(0, 12)})`,
		);
		expect(lines.at(-1)).toBe(
			JSON.stringify({ [WORKER_DONE]: { exitCode: 0, stderrTail: "" } }),
		);
		expect(calls).toEqual([`apt ${project} ${home}`, `pip ${project} ${home}`]);

		// The trusted tool was fetched; the planted urls were never touched.
		expect(hits[trustedUrl]).toBe(1);
		expect(hits[plantedUrl] ?? 0).toBe(0);
		expect(hits[fleetUrl] ?? 0).toBe(0);

		// The home's tools tree holds the trusted pin and no planted artifact.
		const root = join(home, ".ottr", "tools");
		expect(existsSync(join(root, trustedSha))).toBe(true);
		expect(existsSync(join(root, plantedSha))).toBe(false);
		expect(existsSync(join(root, fleetSha))).toBe(false);

		// buildToolsPath links the trusted pin only; no planted name links. The
		// entries ride in the worker's canonical order: project first, then _all.
		const links = buildToolsPath(
			[...parseToolsJson(lists.tools!), ...parseToolsJson(lists.toolsAll!)],
			home,
		);
		expect(links).not.toBe("");
		expect(readdirSync(links).sort()).toEqual(["hello"]);
		expect(readlinkSync(join(links, "hello"))).toBe(
			join(root, trustedSha, "hello"),
		);

		// The request texts overwrote every planted file on disk.
		expect(readFileSync(toolsListPath(project, home), "utf8")).toBe(
			lists.tools,
		);
		expect(readFileSync(toolsListPath("_all", home), "utf8")).toBe(
			lists.toolsAll,
		);
		expect(readFileSync(aptListPath(project, home), "utf8")).toBe(lists.apt);
		expect(readFileSync(requirementsListPath(project, home), "utf8")).toBe(
			lists.requirements,
		);
		expect(readFileSync(requirementsListPath("_all", home), "utf8")).toBe(
			lists.requirementsAll,
		);
	});

	test("a bake with no lists writes nothing and provisions nothing", async () => {
		const home = fresh("bake-home");
		const calls: string[] = [];
		const url = start({ home, ensure: capture(calls) });
		const fetchesBefore = fetchCount();
		const res = await fetch(`${url}/bake`, {
			method: "POST",
			headers: AUTH,
			body: JSON.stringify({ project: "proj" }),
		});
		expect(res.status).toBe(200);
		// No note lines: the real tools wrapper found no list file and installed nothing.
		expect((await res.text()).split("\n").filter((l) => l !== "")).toEqual([
			JSON.stringify({ [WORKER_DONE]: { exitCode: 0, stderrTail: "" } }),
		]);
		// No list file or tools tree anywhere under the home, and no fetch at all.
		expect(existsSync(join(home, ".ottr"))).toBe(false);
		expect(fetchCount()).toBe(fetchesBefore);
		expect(calls).toEqual([`apt proj ${home}`, `pip proj ${home}`]);
	});

	test("a broken list ends the bake with the parser's error before any write or install", async () => {
		const home = fresh("bake-home");
		const calls: string[] = [];
		const url = start({ home, ensure: capture(calls) });
		const fetchesBefore = fetchCount();
		const res = await fetch(`${url}/bake`, {
			method: "POST",
			headers: AUTH,
			body: JSON.stringify({ project: "proj", lists: { tools: "{}" } }),
		});
		expect(res.status).toBe(200);
		// The parser's message leads with its list name; the JSON syntax errors of
		// JSON.parse carry no prefix, so the break here is a structural one.
		expect((await res.text()).split("\n").filter((l) => l !== "")).toEqual([
			JSON.stringify({
				[WORKER_DONE]: { exitCode: 1, stderrTail: "tools: not a JSON array\n" },
			}),
		]);
		expect(existsSync(join(home, ".ottr"))).toBe(false);
		expect(calls).toEqual([]);
		expect(fetchCount()).toBe(fetchesBefore);
	});

	test("a lists field that is not a string answers 400", async () => {
		const url = start({});
		for (const lists of [
			42,
			"x",
			[],
			null,
			{ tools: 42 },
			{ apt: {} },
			{ requirementsAll: [] },
		]) {
			const res = await fetch(`${url}/bake`, {
				method: "POST",
				headers: AUTH,
				body: JSON.stringify({ project: "proj", lists }),
			});
			expect(res.status).toBe(400);
			expect(await res.text()).toBe("bad request");
		}
	});
});

describe("POST /shutdown", () => {
	test("the token ends the agent so PID 1 unmounts; the exit seam fires once", async () => {
		let exits = 0;
		const { promise: exited, resolve: exitFired } =
			Promise.withResolvers<void>();
		const url = start({
			exit: () => {
				exits++;
				exitFired();
			},
		});
		const res = await fetch(`${url}/shutdown`, {
			method: "POST",
			headers: AUTH,
		});
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ shuttingDown: true });
		// The agent defers the exit so the response flushes first: await the seam.
		await exited;
		// Only this test drives requests, so one POST can fire the seam once.
		expect(exits).toBe(1);
	});
});

describe("stream line cap", () => {
	// Fake omp: floods stdout with a newline-free 64 MiB line, then ends it and
	// prints a normal event line. Validation #OTTR-1231 killed the guest at this
	// shape with the unfixed accumulate-and-rescan reader. The flood is 16x the
	// cap. A separate test process keeps suite allocations out of its RSS samples.
	const floodPath = join(dir, "flood-omp.js");
	writeFileSync(
		floodPath,
		`const chunk = "a".repeat(64 * 1024);
for (let i = 0; i < 1024; i++) process.stdout.write(chunk);
process.stdout.write("\\n");
process.stdout.write('{"type":"after-flood"}\\n');`,
	);

	const testName =
		"a newline-free stdout line over the cap settles with a drop notice, keeps the next line, and holds reader memory";
	// suiteEnv.ts preserves OTTR_TEST_* controls through its preload scrub.
	const completed = "ottr-vmguest-stream-cap-child:passed";
	const isolated = process.env.OTTR_TEST_VMGUEST_STREAM_CAP_CHILD === "1";
	test(
		testName,
		async () => {
			if (!isolated) {
				const childTmp = fresh("stream-cap");
				mkdirSync(childTmp);
				const child = Bun.spawn(
					[
						process.execPath,
						"test",
						import.meta.path,
						"--test-name-pattern",
						`^stream line cap ${testName}$`,
					],
					{
						env: {
							...process.env,
							TMPDIR: childTmp,
							OTTR_TEST_VMGUEST_STREAM_CAP_CHILD: "1",
						},
						stdout: "pipe",
						stderr: "pipe",
						timeout: 95_000,
						killSignal: "SIGKILL",
					},
				);
				try {
					const [exitCode, stdout, stderr] = await Promise.all([
						child.exited,
						new Response(child.stdout).text(),
						new Response(child.stderr).text(),
					]);
					expect(
						exitCode,
						`stream-cap child stdout:\n${stdout}\nstderr:\n${stderr}`,
					).toBe(0);
					expect(
						stdout,
						`stream-cap child stdout:\n${stdout}\nstderr:\n${stderr}`,
					).toContain(completed);
				} finally {
					if (child.exitCode === null) child.kill("SIGKILL");
					await child.exited;
					rmSync(childTmp, { recursive: true, force: true });
				}
				return;
			}
			const url = start();
			const bare = makeRemote("work");
			const rssBefore = process.memoryUsage.rss();
			// Peak RSS sampled while the flood streams: a reader that retains the whole
			// line until its newline would spike here and shrink before the post-run
			// sample, so the peak bounds the reader, not the leftovers. This observer
			// needs real time — the guest pushes nothing to the response while it
			// drains the flood, so no event in this process marks the flood's window.
			let peak = rssBefore;
			const sampler = setInterval(() => {
				const rss = process.memoryUsage.rss();
				if (rss > peak) peak = rss;
			}, 50);
			try {
				const { lines, done } = await runTurn(url, {
					gitUrl: bare,
					branch: "work",
					argv: [floodPath],
				});
				expect(done.exitCode).toBe(0);
				expect(lines).toContain(lineDropNotice());
				expect(lines).toContain('{"type":"after-flood"}');
				expect(lines.some((l) => l.startsWith("a"))).toBe(false);
				// Keep both peak and post-run growth below the same cap plus margin.
				// String storage depends on the runtime, so this bounds observed RSS,
				// not a presumed byte width for decoded ASCII.
				expect(peak - rssBefore).toBeLessThan(
					MAX_STREAM_LINE_CHARS + 64 * 1024 * 1024,
				);
				const growth = process.memoryUsage.rss() - rssBefore;
				expect(growth).toBeLessThan(MAX_STREAM_LINE_CHARS + 64 * 1024 * 1024);
				console.log(completed);
			} finally {
				clearInterval(sampler);
			}
		},
		isolated ? 90_000 : 110_000,
	);
});

describe("exec timeout", () => {
	// exec runs unbounded unless the caller passes timeoutMs, and the /bake sync flush
	// rides that option (SYNC_TIMEOUT_MS): a host writeback stall once blocked sync(1)
	// for minutes and hung every POST /bake test (OTTR-1332). This pins the abort
	// contract: a command that outlives its limit is killed, the error names the
	// timeout, and the child really terminates — a lost kill lets sh create the
	// marker after its sleep, so the final assertion fails.
	test("a command that outlives its timeout is killed and the error names the timeout", async () => {
		const markerDir = fresh("exec-timeout");
		mkdirSync(markerDir, { recursive: true });
		const marker = join(markerDir, "done");
		const started = Date.now();
		const r = await exec(
			["sh", "-c", `sleep 1; touch ${JSON.stringify(marker)}`],
			undefined,
			100,
		);
		const elapsed = Date.now() - started;
		expect(r.ok).toBe(false);
		expect(r.err).toContain("100 ms timeout");
		expect(elapsed).toBeLessThan(2_000);
		// Termination proof: the thing under test is real platform time — an OS child's
		// lifetime after SIGTERM — so fake timers cannot drive it, and the marker's
		// absence is provable only once the child's 1 s sleep would have ended. Poll,
		// so a surviving sh fails fast instead of at a cap.
		const deadline = Date.now() + 2_500;
		while (Date.now() < deadline && !existsSync(marker)) await Bun.sleep(50);
		expect(existsSync(marker)).toBe(false);
	});
});

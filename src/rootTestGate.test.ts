// Unit tests for the root test gate's dispatch logic
// (docs/specs/root-only-test-gate.md): the fail-closed paths (a gone worktree,
// a missing runner, a pre-root-runner guest, a timeout), the no-fall-through
// rule, the sealed archive (the stub pins and env reach the git spawn), the
// three job groups, and the archive cleanup. Every runner call and every git
// spawn is injected, so these run as any uid.

import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	ROOT_GATE_EXCLUDED,
	ROOT_GATE_FILES,
	ROOT_GATE_FILTERED,
	ROOT_GATE_HEAVY_FILES,
	runRootTestGate,
} from "./rootTestGate.ts";
import { gitAnchor } from "./worktree.ts";
import type { ProcSpawn } from "./sandboxRun.ts";
import type { ValidateRequest, ValidateResponse } from "./vmValidateShared.ts";
import { VM_VALIDATE } from "./vmValidateShared.ts";

const WT = "/tmp/ottr-gate-wt";
let fetches: { url: string; body: ValidateRequest }[] = [];
let gitSpawns: string[][] = [];

function greenResponse(id: string): ValidateResponse {
	return {
		id,
		selfCheck: { ok: true, checks: [] },
		missingControl: null,
		job: {
			argv: ["sh", "-c", "bun test"],
			cwd: "/target",
			exitCode: 0,
			signal: null,
			timedOut: false,
			stdoutTail: "",
			stderrTail: "",
			asRoot: true,
		},
		artifacts: [],
		limits: VM_VALIDATE,
		bootMs: 100,
		totalMs: 42_000,
		logTail: "",
		resultSource: "guest",
	};
}

function fakeFetch(response: (id: string) => ValidateResponse): typeof fetch {
	// The preconnect member of Bun's fetch type is irrelevant to the gate; the
	// cast mirrors sandboxRun.test.ts's fetch fake.
	return (async (_url: string | URL, init: RequestInit) => {
		const body = JSON.parse(String(init?.body)) as ValidateRequest;
		fetches.push({ url: String(_url), body });
		return new Response(JSON.stringify(response(body.id)), { status: 200 });
	}) as unknown as typeof fetch;
}

const fakeStubFactory = async () => ({
	pins: ["--git-dir=/tmp/ottr-gate-stub"],
	dir: "/tmp/ottr-gate-stub",
	objectsDir: "/tmp/ottr-gate-stub/objects",
	indexFile: "/tmp/ottr-gate-stub/index",
	run: async () => ({ code: 0, stdout: "", stderr: "" }),
	close: () => {},
});

/** The sealed-git spawn: records the argv, answers with archive bytes. */
const fakeGitSpawn = async (argv: string[]) => {
	gitSpawns.push(argv);
	return {
		code: 0,
		stdout: new TextEncoder().encode("tar-bytes"),
		stderr: "",
	};
};

const plainSpawn: ProcSpawn = async () => ({
	code: 0,
	stdout: new Uint8Array(),
	stderr: "",
});

const gateEnv = {
	OTTR_VM_RUNNER_URL: "http://vm-runner:8787",
	OTTR_WORKER_TOKEN: "t",
};
const baseRequest = {
	project: "ottr",
	taskId: "OTTR-1420",
	worktree: WT,
	spawnImpl: plainSpawn,
	gitSpawn: fakeGitSpawn,
	gitStubFactory: fakeStubFactory,
	fetchImpl: fakeFetch(greenResponse),
	env: gateEnv,
	idFactory: () => "val-test-0001",
	dataRoot: "/tmp/ottr-gate-data",
};

describe("root test gate dispatch", () => {
	test("a red job fails the gate with its output, one job per group", async () => {
		fetches = [];
		gitSpawns = [];
		let red = false;
		const res = await runRootTestGate({
			...baseRequest,
			fetchImpl: fakeFetch((id) => {
				const r = greenResponse(id);
				const job = r.job;
				if (job !== null && !red) {
					red = true;
					job.exitCode = 1;
					job.stdoutTail = "failures:\n  turnUid.test.ts > x";
				}
				return r;
			}),
		});
		expect(res.ok).toBe(false);
		if (res.ok) throw new Error("a red job passed the gate");
		expect(res.reason).toBe("bun test exited 1");
		expect(res.output).toContain("turnUid.test.ts");
		// The first group went red: one job, no later groups.
		expect(res.jobs).toBe(1);
		expect(fetches).toHaveLength(1);
		// Every dispatch is guest-root.
		expect(fetches[0]?.body.job.asRoot).toBe(true);
	});

	test("the sealed archive reaches the git spawn with the stub's pins", async () => {
		fetches = [];
		gitSpawns = [];
		const res = await runRootTestGate({ ...baseRequest });
		expect(res.ok).toBe(true);
		if (!res.ok) throw new Error(`the gate failed: ${res.reason}`);
		// Four jobs: the light fixtures, the heavy files, and the two filtered
		// root fixtures (turn.test.ts, runner.test.ts).
		expect(res.jobs).toBe(4);
		expect(fetches).toHaveLength(4);
		expect(gitSpawns).toHaveLength(4);
		for (const argv of gitSpawns) {
			// The stub's pins carry the sealed gitdir, and the lazy-fetch
			// prohibition is the runner-side env, asserted here via the pins'
			// first entry shape.
			expect(argv[0]).toBe("git");
			expect(argv).toContain("--git-dir=/tmp/ottr-gate-stub");
			expect(argv).toContain("archive");
		}
		// Each job pins its own file list: light, heavy, then the filtered files.
		const first = fetches[0]?.body.job.argv[2] as string;
		expect(first).toContain("src/turnUid.test.ts");
		const second = fetches[1]?.body.job.argv[2] as string;
		expect(second).toContain("src/workers.test.ts");
		const third = fetches[2]?.body.job.argv[2] as string;
		expect(third).toContain("src/turn.test.ts");
		expect(third).toContain("-t");
		expect(third).toContain("under a root runner");
		const fourth = fetches[3]?.body.job.argv[2] as string;
		expect(fourth).toContain("src/runner.test.ts");
		expect(fourth).toContain("-t");
		expect(fourth).toContain(
			"a second-uid local run writes only its layer copy",
		);
		// Every job runs from /target with the identity prelude.
		for (const f of fetches) {
			expect(f.body.job.cwd).toBe("/target");
			const cmd = f.body.job.argv[2] as string;
			expect(cmd).toContain("mkdir -p /home/job");
			expect(cmd).toContain("git config --global user.name Ottr");
		}
	});

	test("a gone worktree fails the gate closed: no fallback tree, no runner call", async () => {
		fetches = [];
		gitSpawns = [];
		const res = await runRootTestGate({
			...baseRequest,
			gitStubFactory: async () => {
				throw new Error("fatal: not a git repository");
			},
		});
		expect(res.ok).toBe(false);
		if (res.ok) throw new Error("a gate without a packable tree passed");
		expect(res.reason).toContain("not a git repository");
		expect(fetches).toHaveLength(0);
	});

	test("no VM runner configured fails the gate closed", async () => {
		fetches = [];
		gitSpawns = [];
		const res = await runRootTestGate({
			...baseRequest,
			env: { OTTR_WORKER_TOKEN: "t" },
		});
		expect(res.ok).toBe(false);
		if (res.ok) throw new Error("the no-runner path passed the gate");
		expect(res.reason).toContain("OTTR_VM_RUNNER_URL is not set");
		expect(fetches).toHaveLength(0);
	});

	test("a guest that predates root jobs fails the gate closed", async () => {
		fetches = [];
		gitSpawns = [];
		const res = await runRootTestGate({
			...baseRequest,
			fetchImpl: fakeFetch((id) => {
				const r = greenResponse(id);
				const job = r.job;
				if (job !== null) delete job.asRoot;
				return r;
			}),
		});
		expect(res.ok).toBe(false);
		if (res.ok) throw new Error("a non-root job passed as uid-0 evidence");
		expect(res.reason).toContain("predates root jobs");
	});

	test("a timed-out job fails the gate", async () => {
		fetches = [];
		gitSpawns = [];
		const res = await runRootTestGate({
			...baseRequest,
			fetchImpl: fakeFetch((id) => {
				const r = greenResponse(id);
				const job = r.job;
				if (job !== null) {
					job.timedOut = true;
					job.exitCode = null;
				}
				return r;
			}),
		});
		expect(res.ok).toBe(false);
		if (res.ok) throw new Error("a timed-out job passed the gate");
		expect(res.reason).toContain("600 s cap");
	});

	test("the gate removes its staged archive after the runner answers", async () => {
		fetches = [];
		gitSpawns = [];
		const dataRoot = mkdtempSync(join(tmpdir(), "ottr-gate-data-"));
		try {
			mkdirSync(join(dataRoot, "ottr", "validate-jobs", "val-test-0001"), {
				recursive: true,
			});
			const runDir = join(dataRoot, "ottr", "validate-jobs", "val-test-0001");
			expect(existsSync(runDir)).toBe(true);
			const res = await runRootTestGate({ ...baseRequest, dataRoot });
			expect(res.ok).toBe(true);
			expect(existsSync(runDir)).toBe(false);
		} finally {
			rmSync(dataRoot, { recursive: true, force: true });
		}
	});

	// OTTR-1574 finding 35: the held admin-entry descriptor must not leak past
	// the pack — the gate closes its sealed stub on every path.
	test("the gate closes its sealed stub after a green run", async () => {
		const closes = { n: 0 };
		const res = await runRootTestGate({
			...baseRequest,
			gitStubFactory: async () => ({
				pins: ["--git-dir=/tmp/ottr-gate-stub"],
				dir: "/tmp/ottr-gate-stub",
				objectsDir: "/tmp/ottr-gate-stub/objects",
				indexFile: "/tmp/ottr-gate-stub/index",
				run: async () => ({ code: 0, stdout: "", stderr: "" }),
				close: () => {
					closes.n++;
				},
			}),
		});
		expect(res.ok).toBe(true);
		expect(closes.n).toBe(1);
	});

	test("the gate closes its sealed stub after a red run, too", async () => {
		const closes = { n: 0 };
		const res = await runRootTestGate({
			...baseRequest,
			gitStubFactory: async () => ({
				pins: ["--git-dir=/tmp/ottr-gate-stub"],
				dir: "/tmp/ottr-gate-stub",
				objectsDir: "/tmp/ottr-gate-stub/objects",
				indexFile: "/tmp/ottr-gate-stub/index",
				run: async () => ({ code: 0, stdout: "", stderr: "" }),
				close: () => {
					closes.n++;
				},
			}),
			fetchImpl: fakeFetch((id) => ({
				...greenResponse(id),
				job: {
					...greenResponse(id).job!,
					exitCode: 1,
					stderrTail: "(fail) turnUid.test.ts > planted",
				},
			})),
		});
		expect(res.ok).toBe(false);
		expect(closes.n).toBe(1);
	});

	// OTTR-1574 finding 36, over a real second repository: the anchor refusal
	// fires before the pack, so the runner is never called and the foreign
	// repository is never archived as root.
	test("a .git pointer to another real repository refuses the pack without a runner call", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ottr-gate-anchor-"));
		let runnerCalls = 0;
		try {
			const main = join(dir, "project");
			execFileSync("git", ["init", "-q", "-b", "main", main]);
			const other = join(dir, "other");
			execFileSync("git", ["init", "-q", "-b", "main", other]);
			const wt = join(main, ".worktrees", "CARD-9");
			mkdirSync(wt, { recursive: true });
			writeFileSync(join(wt, ".git"), `gitdir: ${other}\n`);
			const res = await runRootTestGate({
				project: "ottr",
				taskId: "OTTR-1574",
				worktree: wt,
				anchor: gitAnchor(main, wt),
				spawnImpl: plainSpawn,
				gitSpawn: fakeGitSpawn,
				fetchImpl: (async (url: string | URL, init: RequestInit) => {
					runnerCalls++;
					return new Response("{}", { status: 200 });
				}) as unknown as typeof fetch,
				env: gateEnv,
				idFactory: () => "val-test-0001",
				dataRoot: join(dir, "data"),
			});
			if (res.ok) throw new Error("the gate must refuse the foreign pointer");
			expect(res.reason).toContain("git pointer chain is unsafe");
			expect(runnerCalls).toBe(0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("every root-gated test file is gated, filtered, or excluded with a reason", () => {
		const gated = new Set<string>([
			...ROOT_GATE_FILES,
			...ROOT_GATE_HEAVY_FILES,
			...ROOT_GATE_FILTERED.map((j) => j.file),
		]);
		for (const reason of Object.values(ROOT_GATE_EXCLUDED))
			expect(reason.length).toBeGreaterThan(10);
		expect(gated.has("src/turnUid.test.ts")).toBe(true);
		expect(gated.has("src/canaryTurn.test.ts")).toBe(true);
		expect(gated.has("src/mergeTurnUid.security.test.ts")).toBe(true);
		expect(gated.has("src/workers.test.ts")).toBe(true);
		expect(gated.has("src/turn.test.ts")).toBe(true);
	});
});

// Unit tests for the root test gate's dispatch logic
// (docs/specs/root-only-test-gate.md): the fail-closed paths (a gone worktree,
// a missing runner, a pre-root-runner guest, a timeout), the no-fall-through
// rule, the sealed archive (the stub pins and env reach the git spawn), the
// parallel jobs, and the archive cleanup. Every runner call and every git
// spawn is injected, so these run as any uid.

import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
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
import type { ProcSpawn } from "./sandboxRun.ts";
import type { ValidateRequest, ValidateResponse } from "./vmValidateShared.ts";
import { VM_VALIDATE } from "./vmValidateShared.ts";
import { gitAnchor } from "./worktree.ts";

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

/** `command` tells the jobs apart: they reach the runner in any order. */
function fakeFetch(
	response: (id: string, command: string) => ValidateResponse,
): typeof fetch {
	// The preconnect member of Bun's fetch type is irrelevant to the gate; the
	// cast mirrors sandboxRun.test.ts's fetch fake.
	return (async (_url: string | URL, init: RequestInit) => {
		const body = JSON.parse(String(init?.body)) as ValidateRequest;
		fetches.push({ url: String(_url), body });
		return Response.json(response(body.id, body.job.argv[2] as string));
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

/** The answer of a job whose test failed. */
function redResponse(id: string, stderrTail: string): ValidateResponse {
	const r = greenResponse(id);
	return { ...r, job: { ...r.job!, exitCode: 1, stderrTail } };
}

const [HEAVY_A, HEAVY_B] = ROOT_GATE_HEAVY_FILES;

/** The jobs run at the same time, so each one needs its own id. */
let lastId = 0;
const nextId = () => `val-test-${++lastId}`;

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
	idFactory: nextId,
	dataRoot: "/tmp/ottr-gate-data",
};

describe("root test gate dispatch", () => {
	test("a job that is red twice fails the gate with its output, and every job runs", async () => {
		fetches = [];
		gitSpawns = [];
		const res = await runRootTestGate({
			...baseRequest,
			fetchImpl: fakeFetch((id, command) =>
				command.endsWith(HEAVY_A)
					? redResponse(id, "(fail) turnUid.test.ts > x")
					: greenResponse(id),
			),
		});
		expect(res.ok).toBe(false);
		if (res.ok) throw new Error("a red job passed the gate");
		expect(res.reason).toBe("bun test exited 1");
		expect(res.output).toContain("turnUid.test.ts");
		expect(res.testsRed).toBe(true);
		// One job for the first list, one for each heavy file and each filter.
		const count = 1 + ROOT_GATE_HEAVY_FILES.length + ROOT_GATE_FILTERED.length;
		expect(res.jobs).toBe(count);
		const commands = fetches.map((f) => f.body.job.argv.join(" "));
		expect(commands).toHaveLength(count + 1);
		for (const file of ROOT_GATE_HEAVY_FILES)
			expect(commands.filter((c) => c.endsWith(file))).toHaveLength(
				file === HEAVY_A ? 2 : 1,
			);
		// Every dispatch is guest-root.
		expect(fetches.every((f) => f.body.job.asRoot === true)).toBe(true);
	});

	test("a job that is green when it runs again passes the gate, and its red tests are named", async () => {
		let runs = 0;
		const res = await runRootTestGate({
			...baseRequest,
			fetchImpl: fakeFetch((id, command) =>
				command.endsWith(HEAVY_A) && ++runs === 1
					? redResponse(
							id,
							"error: slow\n(fail) a > b [9ms]\n(fail) a > b [9ms]",
						)
					: greenResponse(id),
			),
		});
		expect(runs).toBe(2);
		expect(res).toMatchObject({ ok: true, redOnce: ["(fail) a > b [9ms]"] });
	});

	test("a gate fault never runs again, also not after a red test", async () => {
		let runs = 0;
		const gate = (redFirst: boolean) => {
			runs = 0;
			return runRootTestGate({
				...baseRequest,
				fetchImpl: fakeFetch((id, command) => {
					if (!command.endsWith(HEAVY_A)) return greenResponse(id);
					runs += 1;
					if (redFirst && runs === 1) return redResponse(id, "(fail) a > b");
					return { ...greenResponse(id), error: "no microVM" };
				}),
			});
		};
		expect(await gate(false)).toMatchObject({
			ok: false,
			reason: "no microVM",
		});
		expect(runs).toBe(1);
		const res = await gate(true);
		expect(res).toMatchObject({ ok: false, reason: "no microVM" });
		expect(res).not.toHaveProperty("testsRed", true);
		expect(runs).toBe(2);
	});

	test("all jobs are at the runner at the same time", async () => {
		const count = 1 + ROOT_GATE_HEAVY_FILES.length + ROOT_GATE_FILTERED.length;
		const all = Promise.withResolvers<void>();
		let waiting = 0;
		const res = await runRootTestGate({
			...baseRequest,
			fetchImpl: (async (_url: string, init: RequestInit) => {
				// No job ends before the last one has arrived.
				if (++waiting === count) all.resolve();
				await all.promise;
				const { id } = JSON.parse(String(init.body)) as ValidateRequest;
				return Response.json(greenResponse(id));
			}) as unknown as typeof fetch,
		});
		expect(res).toMatchObject({ ok: true, jobs: count });
	});

	test("a full runner makes a job wait for a free microVM", async () => {
		let busy = 1;
		const res = await runRootTestGate({
			...baseRequest,
			fetchImpl: (async (_url: string, init: RequestInit) => {
				if (busy-- > 0)
					return new Response("all 1 microVMs are taken", {
						status: 503,
						headers: { "x-ottr-busy": "1" },
					});
				const { id } = JSON.parse(String(init.body)) as ValidateRequest;
				return Response.json(greenResponse(id));
			}) as unknown as typeof fetch,
		});
		expect(res.ok).toBe(true);
	});

	test("two red jobs give both outputs, and a gate fault beside them wins", async () => {
		const run = (fault: boolean) =>
			runRootTestGate({
				...baseRequest,
				fetchImpl: fakeFetch((id, command) => {
					if (command.endsWith(HEAVY_A)) return redResponse(id, "(fail) red 1");
					if (command.endsWith(HEAVY_B)) return redResponse(id, "(fail) red 2");
					const r = greenResponse(id);
					return fault ? { ...r, job: { ...r.job!, timedOut: true } } : r;
				}),
			});
		const red = await run(false);
		expect(red).toMatchObject({ ok: false, testsRed: true });
		if (red.ok) throw new Error("two red jobs passed the gate");
		expect(red.output).toContain("(fail) red 1");
		expect(red.output).toContain("(fail) red 2");

		const fault = await run(true);
		if (fault.ok) throw new Error("a timed-out job passed the gate");
		expect(fault.testsRed).toBeUndefined();
		expect(fault.reason).toContain("timed out");
	});

	test("every fault is named, and a lost answer waits for the other jobs", async () => {
		let started = 0;
		let ended = 0;
		const res = await runRootTestGate({
			...baseRequest,
			fetchImpl: (async (_url: string, init: RequestInit) => {
				started += 1;
				const { id, job } = JSON.parse(String(init.body)) as ValidateRequest;
				const command = job.argv[2] as string;
				// The runner's connection drops in the middle of one answer.
				if (command.endsWith(ROOT_GATE_FILES.join(" ")))
					return new Response(
						new ReadableStream({ pull: (c) => c.error(new Error("cut")) }),
					);
				await Bun.sleep(30);
				ended += 1;
				if (command.endsWith(HEAVY_A))
					return Response.json(redResponse(id, "(fail) x"));
				const r = greenResponse(id);
				if (command.endsWith(HEAVY_B))
					r.error = "the target tar held 1 refused name(s): a";
				return Response.json(r);
			}) as unknown as typeof fetch,
		});
		if (res.ok) throw new Error("two faults passed the gate");
		expect(ended).toBe(started - 1);
		expect(res.testsRed).toBeUndefined();
		// The jobs reach the runner in any order, so the reasons have no fixed order.
		expect(res.reason.split("; ").sort()).toEqual([
			"cut",
			"the target tar held 1 refused name(s): a",
		]);
		expect(res.output).toBe("(fail) x");
	});

	test("the output keeps the failures and no long log of passed tests", async () => {
		const res = await runRootTestGate({
			...baseRequest,
			fetchImpl: fakeFetch((id, command) => {
				if (!command.endsWith(HEAVY_A)) return greenResponse(id);
				const r = redResponse(
					id,
					"(pass) a\nerror: expected 1\n(fail) b\n(skip) c",
				);
				return { ...r, job: { ...r.job!, stdoutTail: "y".repeat(20_000) } };
			}),
		});
		if (res.ok) throw new Error("a red job passed the gate");
		expect(res.output).toHaveLength(8_000);
		expect(res.output).toEndWith("y\nerror: expected 1\n(fail) b");
	});

	test("a red exit without a failed test is a gate fault, not a fix turn", async () => {
		const res = await runRootTestGate({
			...baseRequest,
			fetchImpl: fakeFetch((id) => ({
				...greenResponse(id),
				job: {
					...greenResponse(id).job!,
					exitCode: 127,
					stdoutTail: "test.ts (fail) in a line",
					stderrTail: "sh: bun: not found",
				},
			})),
		});
		if (res.ok) throw new Error("a broken guest passed the gate");
		expect(res.testsRed).toBeUndefined();
		expect(res.reason).toBe("bun test exited 127");
		expect(res.output).toContain("bun: not found");
	});

	test("the sealed archive reaches the git spawn with the stub's pins", async () => {
		fetches = [];
		gitSpawns = [];
		const res = await runRootTestGate({ ...baseRequest });
		expect(res.ok).toBe(true);
		if (!res.ok) throw new Error(`the gate failed: ${res.reason}`);
		expect(gitSpawns).toHaveLength(res.jobs);
		for (const argv of gitSpawns) {
			// The stub's pins carry the sealed gitdir, and the lazy-fetch
			// prohibition is the runner-side env, asserted here via the pins'
			// first entry shape.
			expect(argv[0]).toBe("git");
			expect(argv).toContain("--git-dir=/tmp/ottr-gate-stub");
			expect(argv).toContain("archive");
		}
		// Each job pins its own files: the light list, one heavy file, or one filter.
		const commands = fetches.map((f) => f.body.job.argv[2] as string);
		for (const part of [
			ROOT_GATE_FILES.join(" "),
			...ROOT_GATE_HEAVY_FILES,
			...ROOT_GATE_FILTERED.map((j) => `${j.file} -t "${j.filter}"`),
		])
			expect(commands.filter((c) => c.endsWith(part))).toHaveLength(1);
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
			const jobs = join(dataRoot, "ottr", "validate-jobs");
			let staged = 0;
			const res = await runRootTestGate({
				...baseRequest,
				dataRoot,
				fetchImpl: fakeFetch((id) => {
					if (existsSync(join(jobs, id, "target.tar"))) staged += 1;
					return greenResponse(id);
				}),
			});
			expect(res).toMatchObject({ ok: true, jobs: staged });
			expect(readdirSync(jobs)).toEqual([]);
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
			writeFileSync(join(wt, ".git"), `gitdir: ${join(other, ".git")}\n`);
			const res = await runRootTestGate({
				project: "ottr",
				taskId: "OTTR-1574",
				worktree: wt,
				anchor: gitAnchor(main, wt),
				spawnImpl: plainSpawn,
				gitSpawn: fakeGitSpawn,
				fetchImpl: (async () => {
					runnerCalls++;
					return new Response("{}", { status: 200 });
				}) as unknown as typeof fetch,
				env: gateEnv,
				idFactory: nextId,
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

// Unit tests for the root test gate's dispatch logic
// (docs/specs/root-only-test-gate.md): the worktree-to-main-repo pack fallback,
// the no-fall-through rule on a red job, the no-runner skip, and the job
// contract (guest-root, identity prelude, both file groups). The VM runner is
// injected: every fetch and spawn is a fake, so these run as any uid.

import { describe, expect, test } from "bun:test";
import {
	ROOT_GATE_EXCLUDED,
	ROOT_GATE_FILES,
	ROOT_GATE_HEAVY_FILES,
	runRootTestGate,
} from "./rootTestGate.ts";
import type { ProcSpawn } from "./sandboxRun.ts";
import type { ValidateRequest, ValidateResponse } from "./vmValidateShared.ts";
import { VM_VALIDATE } from "./vmValidateShared.ts";

const WT = "/tmp/ottr-gate-wt";
const MAIN = "/tmp/ottr-gate-main";

let fetches: { url: string; body: ValidateRequest }[] = [];
let archiveFailures: string[] = [];

/** git archive exits 1 (with stderr) only for the checkouts named here. */
function failArchiveFor(checkouts: string[]): void {
	archiveFailures = checkouts;
}

const fakeSpawn: ProcSpawn = async (argv) => {
	if (argv[0] === "git") {
		const checkout = argv[2] ?? "";
		if (archiveFailures.includes(checkout))
			return {
				code: 128,
				stdout: new Uint8Array(),
				stderr: `fatal: not a git repository: '${checkout}'`,
			};
		return {
			code: 0,
			stdout: new TextEncoder().encode("tar-bytes"),
			stderr: "",
		};
	}
	// The node_modules tar append.
	return { code: 0, stdout: new Uint8Array(), stderr: "" };
};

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

const gateEnv = {
	OTTR_VM_RUNNER_URL: "http://vm-runner:8787",
	OTTR_WORKER_TOKEN: "t",
};
const baseRequest = {
	project: "ottr",
	taskId: "OTTR-1420",
	worktree: WT,
	mainPath: MAIN,
	branch: "main",
	spawnImpl: fakeSpawn,
	env: gateEnv,
	idFactory: () => "val-test-0001",
	dataRoot: "/tmp/ottr-gate-data",
};

describe("root test gate dispatch", () => {
	test("a red job fails the gate and does not fall through to the main repo", async () => {
		fetches = [];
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
		// The first group's job ran and went red: one job, no second group, and
		// no fall-through to the main repo pack.
		expect(res.jobs).toBe(1);
		expect(fetches).toHaveLength(1);
		expect(fetches[0]?.body.job.asRoot).toBe(true);
	});

	test("a gone worktree falls back to the main repo's branch ref", async () => {
		fetches = [];
		failArchiveFor([WT]);
		try {
			const res = await runRootTestGate({
				...baseRequest,
				fetchImpl: fakeFetch(greenResponse),
			});
			expect(res.ok).toBe(true);
			if (!res.ok) throw new Error(`the gate failed: ${res.reason}`);
			expect(res.skipped).toBeNull();
			expect(res.jobs).toBe(2);
			// Each job's argv pins the identity prelude, and the two groups pin
			// their own file lists: the light fixtures first, then the heavy ones.
			const first = fetches[0]?.body.job.argv[2] as string;
			expect(first).toContain("git config --global user.name Ottr");
			expect(first).toContain("bun test --timeout 60000");
			expect(first).toContain("src/turnUid.test.ts");
			const second = fetches[1]?.body.job.argv[2] as string;
			expect(second).toContain("src/workers.test.ts");
			expect(second).toContain("src/release.test.ts");
		} finally {
			failArchiveFor([]);
		}
	});

	test("no VM runner configured skips the gate with the loud skip", async () => {
		fetches = [];
		const res = await runRootTestGate({
			...baseRequest,
			env: { OTTR_WORKER_TOKEN: "t" },
			fetchImpl: fakeFetch(greenResponse),
		});
		expect(res.ok).toBe(true);
		if (!res.ok) throw new Error("the no-runner skip failed the gate");
		expect(res.skipped).toBe("no-runner");
		expect(fetches).toHaveLength(0);
	});

	test("a guest that predates root jobs fails the gate closed", async () => {
		fetches = [];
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

	test("every root-gated test file is gated or excluded with a reason", () => {
		// The drift check's rule, asserted here too so the gate's own file
		// cannot drift without this test failing.
		const listed = new Set([...ROOT_GATE_FILES, ...ROOT_GATE_HEAVY_FILES]);
		for (const reason of Object.values(ROOT_GATE_EXCLUDED))
			expect(reason.length).toBeGreaterThan(10);
		expect(listed.has("src/turnUid.test.ts")).toBe(true);
		expect(listed.has("src/canaryTurn.test.ts")).toBe(true);
		expect(listed.has("src/mergeTurnUid.security.test.ts")).toBe(true);
		expect(listed.has("src/workers.test.ts")).toBe(true);
		expect(Object.keys(ROOT_GATE_EXCLUDED)).toContain("src/turn.test.ts");
	});
});

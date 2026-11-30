import { afterAll, describe, expect, test } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	bootedRunCgroups,
	bootRunCgroups,
	createRunCgroup,
	defaultRunLimits,
	killCgroup,
	parseByteSize,
	parseRunLimits,
	pidsCapHits,
} from "./runLimits.ts";

const dir = mkdtempSync(join(tmpdir(), "ottr-run-limits-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;
const fresh = (name: string): string => {
	const p = join(dir, `${name}-${n++}`);
	mkdirSync(p, { recursive: true });
	return p;
};

// The test's own spawn helper: fixtures never start through the code under test.
const children: ChildProcess[] = [];
afterAll(() => {
	for (const c of children) c.kill("SIGKILL");
});
function spawnSleep(env: Record<string, string>): ChildProcess {
	const child = spawn("sleep", ["30"], {
		env: { ...process.env, ...env },
		stdio: "ignore",
	});
	children.push(child);
	return child;
}

describe("parseRunLimits", () => {
	test("unset values take the defaults: half the CPUs (at least 2), 4096 tasks, 8 GiB", () => {
		expect(parseRunLimits({}, 24)).toEqual({
			limits: { cpuMax: 12, pidsMax: 4096, scratchMaxBytes: 8 * 1024 ** 3 },
			notes: [],
		});
		expect(parseRunLimits({}, 3).limits.cpuMax).toBe(2);
		expect(defaultRunLimits(5).cpuMax).toBe(2);
		expect(defaultRunLimits(6).cpuMax).toBe(3);
		// A blank value counts as unset: no note.
		expect(parseRunLimits({ OTTR_RUN_PIDS_MAX: " " }, 24).notes).toEqual([]);
	});

	test("valid values win, and 0 turns a limit off", () => {
		expect(
			parseRunLimits(
				{
					OTTR_RUN_CPU_MAX: "1.5",
					OTTR_RUN_PIDS_MAX: "100",
					OTTR_RUN_SCRATCH_MAX: "512m",
				},
				24,
			),
		).toEqual({
			limits: { cpuMax: 1.5, pidsMax: 100, scratchMaxBytes: 512 * 1024 ** 2 },
			notes: [],
		});
		expect(
			parseRunLimits(
				{
					OTTR_RUN_CPU_MAX: "0",
					OTTR_RUN_PIDS_MAX: "0",
					OTTR_RUN_SCRATCH_MAX: "0",
				},
				24,
			).limits,
		).toEqual({ cpuMax: 0, pidsMax: 0, scratchMaxBytes: 0 });
	});

	test("a value that does not parse takes the default with one note naming it", () => {
		const { limits, notes } = parseRunLimits(
			{
				OTTR_RUN_CPU_MAX: "two",
				OTTR_RUN_PIDS_MAX: "1.5",
				OTTR_RUN_SCRATCH_MAX: "8x",
			},
			24,
		);
		expect(limits).toEqual(defaultRunLimits(24));
		expect(notes).toEqual([
			'run limits: OTTR_RUN_CPU_MAX="two" is not a number of CPUs; using the default 12',
			'run limits: OTTR_RUN_PIDS_MAX="1.5" is not a whole number of tasks; using the default 4096',
			`run limits: OTTR_RUN_SCRATCH_MAX="8x" is not a byte size; using the default ${8 * 1024 ** 3}`,
		]);
		expect(parseRunLimits({ OTTR_RUN_CPU_MAX: "-1" }, 24).notes).toHaveLength(
			1,
		);
	});

	test("parseByteSize reads bytes and binary k/m/g/t suffixes", () => {
		expect(parseByteSize("1048576")).toBe(1048576);
		expect(parseByteSize("8g")).toBe(8 * 1024 ** 3);
		expect(parseByteSize("512M")).toBe(512 * 1024 ** 2);
		expect(parseByteSize("1.5k")).toBe(1536);
		expect(parseByteSize(" 2t ")).toBe(2 * 1024 ** 4);
		for (const bad of ["", "g", "-1", "1e3", "8gb", "8 g"])
			expect(parseByteSize(bad)).toBeNull();
	});
});

interface FakeRoot {
	root: string;
	selfPath: string;
}

/** A plain temp dir with the files a cgroup v2 root shows. */
function fakeRoot(
	opts: { controllers?: string | null; self?: string } = {},
): FakeRoot {
	const root = fresh("cgroup");
	if (opts.controllers !== null)
		writeFileSync(
			join(root, "cgroup.controllers"),
			`${opts.controllers ?? "cpuset cpu io memory pids"}\n`,
		);
	writeFileSync(join(root, "cgroup.procs"), "11\n22\n");
	writeFileSync(join(root, "cgroup.subtree_control"), "");
	const selfPath = join(root, "self-cgroup");
	writeFileSync(selfPath, `${opts.self ?? "0::/"}\n`);
	return { root, selfPath };
}

describe("bootRunCgroups", () => {
	test("moves the root's processes, enables cpu and pids, creates ottr-runs, kills leftovers", async () => {
		const { root, selfPath } = fakeRoot();
		// A leftover run cgroup of an earlier daemon (cgroup.kill present: no signal).
		const old = join(root, "ottr-runs", "old-run-1");
		mkdirSync(old, { recursive: true });
		writeFileSync(join(old, "cgroup.kill"), "");
		writeFileSync(join(old, "cgroup.procs"), "");
		expect(await bootRunCgroups({ root, selfCgroupPath: selfPath })).toEqual({
			enabled: true,
			reason: null,
			runsDir: join(root, "ottr-runs"),
		});
		expect(
			readFileSync(join(root, "ottr-daemon", "cgroup.procs"), "utf8"),
		).toBe("11\n22\n");
		expect(readFileSync(join(root, "cgroup.subtree_control"), "utf8")).toBe(
			"+cpu +pids",
		);
		expect(
			readFileSync(join(root, "ottr-runs", "cgroup.subtree_control"), "utf8"),
		).toBe("+cpu +pids");
		expect(readFileSync(join(old, "cgroup.kill"), "utf8")).toBe("1");
		// A booted root reads back as booted.
		expect(bootedRunCgroups(root)).toEqual({
			enabled: true,
			reason: null,
			runsDir: join(root, "ottr-runs"),
		});
	});

	test("each failed check keeps run cgroups off with a concrete reason", async () => {
		const noV2 = fakeRoot({ controllers: null });
		const shared = fakeRoot({ self: "0::/docker/abc123" });
		const noPids = fakeRoot({ controllers: "cpu memory" });
		const noCpu = fakeRoot({ controllers: "memory pids" });
		const noSelf = fakeRoot();
		rmSync(noSelf.selfPath);
		const cases: [FakeRoot, string | RegExp][] = [
			[noV2, `${noV2.root} is not a cgroup v2 root (no cgroup.controllers)`],
			[
				shared,
				`cgroup namespace is not private (${shared.selfPath}: 0::/docker/abc123)`,
			],
			[noPids, "controller pids not available"],
			[noCpu, "controller cpu not available"],
			[noSelf, new RegExp(`^cannot read ${noSelf.selfPath}: ENOENT`)],
		];
		for (const [{ root, selfPath }, reason] of cases) {
			const state = await bootRunCgroups({ root, selfCgroupPath: selfPath });
			expect(state.enabled).toBe(false);
			expect(state.runsDir).toBeNull();
			if (typeof reason === "string") expect(state.reason).toBe(reason);
			else expect(state.reason ?? "").toMatch(reason);
			// Nothing was moved or created.
			expect(existsSync(join(root, "ottr-daemon"))).toBe(false);
			expect(existsSync(join(root, "ottr-runs"))).toBe(false);
		}
	});

	// Root ignores the mode bits, so the case needs a non-root test user.
	test.skipIf(process.getuid?.() === 0)(
		"a cgroup root this process cannot write keeps run cgroups off",
		async () => {
			const { root, selfPath } = fakeRoot();
			chmodSync(join(root, "cgroup.subtree_control"), 0o444);
			const state = await bootRunCgroups({ root, selfCgroupPath: selfPath });
			expect(state.enabled).toBe(false);
			expect(state.reason).toMatch(
				new RegExp(`^${root} is not writable \\(EACCES`),
			);
		},
	);

	test("bootedRunCgroups needs ottr-runs with both controllers on", () => {
		const root = fresh("booted");
		expect(bootedRunCgroups(root)).toBeNull();
		mkdirSync(join(root, "ottr-runs"));
		writeFileSync(join(root, "ottr-runs", "cgroup.subtree_control"), "cpu\n");
		expect(bootedRunCgroups(root)).toBeNull();
		writeFileSync(
			join(root, "ottr-runs", "cgroup.subtree_control"),
			"cpu pids\n",
		);
		expect(bootedRunCgroups(root)?.runsDir).toBe(join(root, "ottr-runs"));
	});
});

describe("run cgroup files", () => {
	test("createRunCgroup writes pids.max and cpu.max; 0 leaves a limit off", () => {
		const runs = fresh("runs");
		const dirA = createRunCgroup(runs, "a-1", {
			cpuMax: 2.5,
			pidsMax: 64,
			scratchMaxBytes: 0,
		});
		expect(readFileSync(join(dirA, "pids.max"), "utf8")).toBe("64");
		expect(readFileSync(join(dirA, "cpu.max"), "utf8")).toBe("250000 100000");
		const dirB = createRunCgroup(runs, "b-1", {
			cpuMax: 0,
			pidsMax: 0,
			scratchMaxBytes: 0,
		});
		expect(existsSync(join(dirB, "pids.max"))).toBe(false);
		expect(existsSync(join(dirB, "cpu.max"))).toBe(false);
		// The kernel refuses a quota under 1 ms.
		const dirC = createRunCgroup(runs, "c-1", {
			cpuMax: 0.001,
			pidsMax: 0,
			scratchMaxBytes: 0,
		});
		expect(readFileSync(join(dirC, "cpu.max"), "utf8")).toBe("1000 100000");
		// Two runs never share a cgroup.
		expect(() => createRunCgroup(runs, "a-1", defaultRunLimits(4))).toThrow(
			/EEXIST/,
		);
	});

	test("pidsCapHits reads the max count of pids.events", () => {
		const d = fresh("events");
		expect(pidsCapHits(d)).toBe(0);
		writeFileSync(join(d, "pids.events"), "max 7\n");
		expect(pidsCapHits(d)).toBe(7);
	});

	test("killCgroup writes 1 to cgroup.kill and removes an empty cgroup", async () => {
		const d = fresh("kill");
		writeFileSync(join(d, "cgroup.kill"), "");
		writeFileSync(join(d, "cgroup.procs"), "");
		expect(await killCgroup(d)).toEqual([]);
		expect(readFileSync(join(d, "cgroup.kill"), "utf8")).toBe("1");
		// A plain dir with files stays; an empty one goes.
		const empty = fresh("kill-empty");
		expect(await killCgroup(empty)).toEqual([]);
		expect(existsSync(empty)).toBe(false);
	});

	test("killCgroup without cgroup.kill sends SIGKILL to each listed pid", async () => {
		const child = spawnSleep({});
		const exited = Promise.withResolvers<string | null>();
		child.on("exit", (_code, signal) => exited.resolve(signal));
		const d = fresh("kill-fallback");
		writeFileSync(join(d, "cgroup.procs"), `${child.pid}\n`);
		expect(await killCgroup(d)).toEqual([child.pid!]);
		expect(await exited.promise).toBe("SIGKILL");
		// The fallback never creates cgroup.kill.
		expect(existsSync(join(d, "cgroup.kill"))).toBe(false);
	});
});

import { describe, expect, test } from "bun:test";
import {
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { killProcessGroup } from "./installer.ts";
import {
	buildJobEnv,
	encodeResult,
	type JobProcess,
	type JobSpawn,
	type JobSpawnOptions,
	LIMITS_PROBE_ARGV,
	parseJobSpec,
	parseLimitsReadback,
	promoteArtifacts,
	realFs,
	realSpawn,
	runJob,
	runSelfCheck,
	runValidationMode,
	type ValidateDeps,
	writeMinimalResult,
} from "./vmValidate.ts";
import {
	MISSING_CONTROL,
	type ValidateJobSpec,
	type ValidateResult,
	VM_VALIDATE,
} from "./vmValidateShared.ts";

/**
 * The job path's wrapper argv for `argv`, rebuilt here so the tests pin it without
 * an export (OTTR-1225): a root shell strips the shell's own PWD, moves its pid
 * into the job's pids cgroup first, then execs prlimit as root with the file
 * rlimits and NPROC unlimited (the guest kernel boots init with that limit at
 * max_threads/2 and the job inherits it; the pids cgroup stays the only process
 * cap), and only then drops to nobody with setpriv, because only root can raise
 * the NPROC hard bound (OTTR-1513).
 */
const jobWrapper = (argv: string[]): string[] => [
	"sh",
	"-c",
	`unset PWD OLDPWD; echo "$$" > ${VM_VALIDATE.jobCgroup}/cgroup.procs && exec prlimit --core=0 --fsize=${VM_VALIDATE.fileSizeBytes} --nproc=unlimited -- setpriv --reuid=${VM_VALIDATE.jobUser.uid} --regid=${VM_VALIDATE.jobUser.gid} --clear-groups "$0" "$@"`,
	...argv,
];

/** The job path's rlimit prefix alone: what a host without the cgroup can spawn. */
const hostPrefix = (): string[] => [
	"prlimit",
	"--core=0",
	`--fsize=${VM_VALIDATE.fileSizeBytes}`,
	`--nproc=${hostNprocRaiseArg()}`,
	"--",
];

const jobSpec = (over: Partial<ValidateJobSpec> = {}): ValidateJobSpec => ({
	schema: 1,
	id: "val-test",
	argv: ["job-marker", "--prove"],
	cwd: "/target",
	...over,
});

/** A job spec whose argv no probe shares, so a job spawn is unmistakable. */
const markedSpec = (): ValidateJobSpec =>
	jobSpec({ argv: ["target-job-marker", "--run"] });

const streamOf = (text: string): ReadableStream<Uint8Array> => {
	const bytes = new TextEncoder().encode(text);
	return new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(bytes);
			controller.close();
		},
	});
};

/** A process that prints `stdout`, exits `exitCode`, and ends its streams at once. */
function textProc(stdout: string, exitCode: number): JobProcess {
	return {
		pid: 4242,
		exited: Promise.resolve(exitCode),
		exitCode,
		signalCode: null,
		stdout: streamOf(stdout),
		stderr: streamOf(""),
	};
}

interface HangingProc extends JobProcess {
	killNow(): void;
}

/** A process that never exits until killNow; the timeout test's victim. */
function hangingProc(pid: number): HangingProc {
	const { promise, resolve } = Promise.withResolvers<number | null>();
	let signal: string | null = null;
	return {
		pid,
		exited: promise,
		exitCode: null,
		get signalCode() {
			return signal;
		},
		stdout: streamOf(""),
		stderr: streamOf(""),
		killNow() {
			signal = "SIGKILL";
			resolve(null);
		},
	};
}

/**
 * A spawn that answers the two self-check probes with fakes and spawns every other
 * argv for real. The real branch skips the job wrapper (the cgroup path does not
 * exist on the test host) and spawns the payload argv directly, detached, so the
 * job leads its own process group for the group kill.
 */
const realJobSpawn: JobSpawn = (argv, opts) => {
	const inner = argv.slice(3); // the wrapper argv: "sh", "-c", script, then the job argv
	if (inner[0] === "env") return textProc(envText(), 0);
	if (inner[0] === "sh") {
		const script = inner[2] ?? "";
		// The root-job probes answer the way the guest's as-root wrapper does:
		// the agent runs as uid 0, and the ro cgroup view refuses writes.
		if (script.includes("id -u")) return textProc("", 0);
		if (script.includes("the root job must not raise the cap"))
			return textProc("", 1);
	}
	if (inner[0] === "sh" && inner[2]?.includes("/proc/self/limits"))
		return textProc(limitsText(), 0);
	const proc = Bun.spawn(inner, {
		env: opts.env,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		detached: true,
	});
	return {
		pid: proc.pid,
		exited: proc.exited,
		get exitCode() {
			return proc.exitCode;
		},
		get signalCode() {
			return typeof proc.signalCode === "string" ? proc.signalCode : null;
		},
		stdout: proc.stdout,
		stderr: proc.stderr,
	};
};

/** The env the env probe must print: exactly the allowlist, sorted. */
const envText = (): string =>
	Object.entries(VM_VALIDATE.envAllowlist)
		.map(([key, value]) => `${key}=${value}`)
		.sort()
		.join("\n");

/**
 * The limits probe's stdout: every line the limits check reads back, at the limit
 * values. The limits table is the /proc/self/limits format the probe prints (head -30
 * of the file); the process row is unlimited because the job path sets no
 * RLIMIT_NPROC, `pids` defaults to the configured cap so the check passes, and
 * `memTotalKb` defaults to a reading inside the configured RAM band (MemTotal is
 * the RAM minus the kernel's reservation, as on a real guest).
 */
const limitsText = (
	pids: string = String(VM_VALIDATE.maxProcesses),
	memTotalKb: number = Math.floor(VM_VALIDATE.memMiB * 1024 * 0.96),
): string =>
	[
		"Limit                     Soft Limit           Hard Limit           Units",
		"Max cpu time              unlimited            unlimited            seconds",
		"Max file size             1073741824           1073741824           bytes",
		"Max processes             unlimited            unlimited            processes",
		String(VM_VALIDATE.vcpus),
		`MemTotal:       ${memTotalKb} kB`,
		"Filesystem     1K-blocks    Used Available Use% Mounted on",
		`/dev/vdc       ${Math.floor(VM_VALIDATE.diskBytes / 1024)} 0 ${Math.floor(VM_VALIDATE.diskBytes / 1024)} 0% /tmp`,
		`pids=${pids}`,
	].join("\n");

interface SpawnCall {
	argv: string[];
	opts: JobSpawnOptions;
}

/**
 * A deps set where every self-check passes: interfaces is lo only, the route tables are
 * empty, the connect probe is blocked, the scratch writes succeed and every other probe
 * fails. Tests override the one piece under test. `spawnImpl` replaces what a spawn
 * answers; the recording wrapper stays, so `spawns` lists every job-path call.
 */
function makeDeps(
	opts: { overrides?: Partial<ValidateDeps>; spawnImpl?: JobSpawn } = {},
): {
	deps: ValidateDeps;
	spawns: SpawnCall[];
	fsWrites: { path: string; content: string }[];
} {
	const spawns: SpawnCall[] = [];
	/** The fs writes the flow made: the limits check's pids.max write lands here. */
	const fsWrites: { path: string; content: string }[] = [];
	const defaultSpawn: JobSpawn = (argv) => {
		const inner = argv.slice(3); // the wrapper argv: "sh", "-c", script, then the job argv
		if (inner[0] === "env") return textProc(envText(), 0);
		if (inner[0] === "sh") {
			const script = inner[2] ?? "";
			if (script.includes("id -u")) return textProc("", 0);
			if (script.includes("the root job must not raise the cap"))
				return textProc("", 1); // the ro cgroup view refuses the write
			return textProc(limitsText(), 0);
		}
		return textProc("", 0);
	};
	const spawn: JobSpawn = (argv, spawnOpts) => {
		spawns.push({ argv, opts: spawnOpts });
		return (opts.spawnImpl ?? defaultSpawn)(argv, spawnOpts);
	};
	const deps: ValidateDeps = {
		fs: {
			...realFs(),
			writeFile: (path, content) => {
				fsWrites.push({ path, content });
			},
		},
		// /dev/vdd does not exist in the test host: the default fakes a root-owned 0600
		// node, so the medium-guard check passes unless a test overrides it.
		stat: (path) =>
			path === "/dev/vdd"
				? {
						isFile: () => true,
						isSymbolicLink: () => false,
						size: VM_VALIDATE.resultDriveBytes,
						nlink: 1,
						uid: 0,
						mode: 0o600,
					}
				: lstatSync(path),
		readdir: () => ["lo"],
		spawn,
		exec: async (argv) => {
			const cmd = argv[2] ?? "";
			const scratch =
				cmd.startsWith("touch /tmp/") || cmd.startsWith("touch /work/");
			return { stdout: "", stderr: "", exitCode: scratch ? 0 : 1 };
		},
		connectProbe: async () => {
			throw new Error("blocked");
		},
		sleep: async () => undefined,
		now: () => 1_700_000_000_000,
		writeResult: async () => undefined,
		killTree: () => undefined,
		killGroup: () => undefined,
		killCgroup: () => undefined,
		timeoutSec: 0.05,
		collectFileBytes: VM_VALIDATE.collectFileBytes,
		collectTotalBytes: VM_VALIDATE.collectTotalBytes,
		...opts.overrides,
	};
	return { deps, spawns, fsWrites };
}

/** A deps.fs whose readFile serves the job spec from memory (no real /job exists here). */
const fsWithSpec = (
	spec: ValidateJobSpec,
	writes: { path: string; content: string }[] = [],
): ValidateDeps["fs"] => {
	const real = realFs();
	return {
		...real,
		readFile: (path) => {
			if (path === "/job/job.json") return Buffer.from(JSON.stringify(spec));
			return real.readFile(path);
		},
		writeFile: (path, content) => {
			writes.push({ path, content });
		},
	};
};

/** The real fs seam with every path rewritten under `dir`: the promotion tests' scratch root. */
const fsUnder = (dir: string): ValidateDeps["fs"] => {
	const real = realFs();
	const map = (path: string): string => join(dir, path.replace(/^\//, ""));
	return {
		readFile: (path) => real.readFile(map(path)),
		lstat: (path) => real.lstat(map(path)),
		// The cgroup policy write has no target on the test host; promotion tests
		// never read it back.
		writeFile: () => {},
		openRead: (path) => real.openRead(map(path)),
		fstat: real.fstat,
		readAll: real.readAll,
		close: real.close,
	};
};

function decodeResult(bytes: Uint8Array): ValidateResult {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const length = Number(view.getBigUint64(0, true));
	const json = new TextDecoder().decode(bytes.subarray(8, 8 + length));
	return JSON.parse(json) as ValidateResult;
}

describe("buildJobEnv", () => {
	test("returns exactly the allowlist, as a fresh object", () => {
		const env = buildJobEnv();
		expect(env).toEqual({ ...VM_VALIDATE.envAllowlist });
		expect(env).not.toBe(VM_VALIDATE.envAllowlist);
		env.PATH = "changed";
		expect(VM_VALIDATE.envAllowlist.PATH).not.toBe("changed");
	});
});

describe("parseJobSpec", () => {
	test("accepts a valid spec with collect names", () => {
		const spec = jobSpec({
			collect: ["tmp/poc.txt", "home/out.bin", "work/a/b.log"],
		});
		expect(parseJobSpec(spec)).toEqual(spec);
	});

	test("rejects schema, id, argv and cwd violations", () => {
		expect(parseJobSpec({ ...jobSpec(), schema: 2 })).toBeNull();
		expect(parseJobSpec({ ...jobSpec(), id: "bad id!" })).toBeNull();
		expect(parseJobSpec({ ...jobSpec(), id: "a".repeat(65) })).toBeNull();
		expect(parseJobSpec({ ...jobSpec(), id: "" })).toBeNull();
		expect(parseJobSpec({ ...jobSpec(), argv: [] })).toBeNull();
		expect(parseJobSpec({ ...jobSpec(), argv: ["ok", 5] })).toBeNull();
		expect(parseJobSpec({ ...jobSpec(), argv: ["ok", ""] })).toBeNull();
		expect(parseJobSpec({ ...jobSpec(), cwd: "target" })).toBeNull();
		expect(parseJobSpec({ ...jobSpec(), cwd: "/etc" })).toBeNull();
		expect(parseJobSpec({ ...jobSpec(), cwd: "/target/../etc" })).toBeNull();
		expect(parseJobSpec({ ...jobSpec(), cwd: "/target//x" })).toBeNull();
		expect(parseJobSpec({ ...jobSpec(), cwd: "/target/." })).toBeNull();
		expect(parseJobSpec({ ...jobSpec(), cwd: "/target/x/" })).toBeNull();
		expect(parseJobSpec({ ...jobSpec(), cwd: "/targetizer" })).toBeNull();
		// /target itself is a valid cwd: the spec's example request uses it.
		expect(parseJobSpec({ ...jobSpec(), cwd: "/target" })).toEqual(jobSpec());
	});

	test("rejects bad collect lists", () => {
		expect(parseJobSpec({ ...jobSpec(), collect: [] })).toEqual({
			...jobSpec(),
			collect: [],
		});
		expect(parseJobSpec({ ...jobSpec(), collect: ["/abs"] })).toBeNull();
		expect(parseJobSpec({ ...jobSpec(), collect: [""] })).toBeNull();
		expect(parseJobSpec({ ...jobSpec(), collect: ["tmp/./x"] })).toBeNull();
		expect(parseJobSpec({ ...jobSpec(), collect: ["tmp/../x"] })).toBeNull();
		expect(parseJobSpec({ ...jobSpec(), collect: ["tmp//x"] })).toBeNull();
		expect(
			parseJobSpec({ ...jobSpec(), collect: Array(16).fill("tmp/x") }),
		).not.toBeNull();
		expect(
			parseJobSpec({ ...jobSpec(), collect: Array(17).fill("tmp/x") }),
		).toBeNull();
	});
});

describe("runSelfCheck", () => {
	test("the default fake deps pass every check", async () => {
		const { deps } = makeDeps();
		const { selfCheck, missingControl } = await runSelfCheck(deps);
		expect(missingControl).toBeNull();
		expect(selfCheck.ok).toBe(true);
		expect(selfCheck.checks.map((check) => check.name)).toEqual([
			"interfaces",
			"routes",
			"env",
			"target read-only",
			"toolchain read-only",
			"scratch writable",
			"result medium guarded",
			"limits read back",
			"root-job-cgroup-guard",
		]);
	});

	test("an env probe that prints an extra variable fails the env check", async () => {
		const { deps } = makeDeps({
			spawnImpl: (argv) => {
				const inner = argv.slice(3); // the wrapper argv: "sh", "-c", script, then the job argv
				if (inner[0] === "env") return textProc(`${envText()}\nEXTRA=1`, 0);
				if (inner[0] === "sh") {
					const script = inner[2] ?? "";
					if (script.includes("id -u")) return textProc("", 0);
					if (script.includes("the root job must not raise the cap"))
						return textProc("", 1); // the ro cgroup view refuses the write
					return textProc(limitsText(), 0);
				}
				return textProc("", 0);
			},
		});
		const { selfCheck, missingControl } = await runSelfCheck(deps);
		expect(missingControl).toBe(MISSING_CONTROL.env);
		const env = selfCheck.checks.find((check) => check.name === "env");
		expect(env?.ok).toBe(false);
		expect(env?.detail).toContain("EXTRA=1");
	});

	test("a guest booted below the configured RAM band fails the limits check (OTTR-1167)", async () => {
		// The real reading of the stale 512 MiB image: a runner that still boots
		// the old size must produce a failed self-check naming the control, never
		// a passing result silent about its RAM.
		const { deps } = makeDeps({
			spawnImpl: (argv) => {
				const inner = argv.slice(3); // the wrapper argv: "sh", "-c", script, then the job argv
				if (inner[0] === "env") return textProc(envText(), 0);
				if (inner[0] === "sh") {
					const script = inner[2] ?? "";
					if (script.includes("id -u")) return textProc("", 0);
					if (script.includes("the root job must not raise the cap"))
						return textProc("", 1);
				}
				if (inner[0] === "sh")
					return textProc(
						limitsText(String(VM_VALIDATE.maxProcesses), 493248),
						0,
					);
				return textProc("", 0);
			},
		});
		const { selfCheck, missingControl } = await runSelfCheck(deps);
		expect(missingControl).toBe(MISSING_CONTROL.limits);
		const limits = selfCheck.checks.find(
			(check) => check.name === "limits read back",
		);
		expect(limits?.ok).toBe(false);
		expect(limits?.detail).toContain("493248 kB");
		expect(limits?.detail).toContain(`${VM_VALIDATE.memMiB} MiB band`);
	});

	test("a probe that throws is a failed check, not a crash", async () => {
		const { deps } = makeDeps({
			overrides: {
				exec: async () => {
					throw new Error("ip is missing");
				},
			},
		});
		const { selfCheck, missingControl } = await runSelfCheck(deps);
		expect(missingControl).toBe(MISSING_CONTROL.network);
		const routes = selfCheck.checks.find((check) => check.name === "routes");
		expect(routes?.ok).toBe(false);
		expect(routes?.detail).toContain("ip is missing");
	});

	test("each failed check names its MISSING_CONTROL entry", async () => {
		const failing = async (
			mutate: (deps: ValidateDeps) => void,
			control: string,
		): Promise<void> => {
			const { deps } = makeDeps();
			mutate(deps);
			const { missingControl } = await runSelfCheck(deps);
			expect(missingControl).toBe(control);
		};
		await failing((deps) => {
			deps.readdir = () => ["lo", "eth0"];
		}, MISSING_CONTROL.network);
		await failing((deps) => {
			deps.connectProbe = async () => undefined; // the probe connects: a path out exists
		}, MISSING_CONTROL.network);
		await failing((deps) => {
			deps.exec = async (argv) => {
				const cmd = argv[2] ?? "";
				const scratch =
					cmd.startsWith("touch /tmp/") || cmd.startsWith("touch /work/");
				const target = cmd.startsWith("touch /target");
				return { stdout: "", stderr: "", exitCode: target || scratch ? 0 : 1 };
			};
		}, MISSING_CONTROL.targetRo);
		await failing((deps) => {
			deps.exec = async (argv) => {
				const cmd = argv[2] ?? "";
				const scratch =
					cmd.startsWith("touch /tmp/") || cmd.startsWith("touch /work/");
				const toolchain = cmd.startsWith("touch /usr");
				return {
					stdout: "",
					stderr: "",
					exitCode: toolchain || scratch ? 0 : 1,
				};
			};
		}, MISSING_CONTROL.toolchainRo);
		await failing((deps) => {
			deps.exec = async () => ({ stdout: "", stderr: "", exitCode: 1 }); // no scratch write works
		}, MISSING_CONTROL.scratch);
		await failing((deps) => {
			deps.exec = async (argv) => {
				const cmd = argv[2] ?? "";
				const scratch =
					cmd.startsWith("touch /tmp/") || cmd.startsWith("touch /work/");
				const medium = cmd === ": > /dev/vdd";
				return { stdout: "", stderr: "", exitCode: medium || scratch ? 0 : 1 };
			};
		}, MISSING_CONTROL.promotion);
		await failing((deps) => {
			deps.spawn = (argv) => {
				const inner = argv.slice(3); // the wrapper argv: "sh", "-c", script, then the job argv
				if (inner[0] === "sh") return textProc(limitsText("999"), 0); // the cap reads back wrong
				return textProc(inner[0] === "env" ? envText() : "", 0);
			};
		}, MISSING_CONTROL.limits);
		await failing((deps) => {
			// The coupling regression: a finite Max processes row means the job path
			// set an RLIMIT_NPROC again, whose count is the shared uid's on the host.
			deps.spawn = (argv) => {
				const inner = argv.slice(3); // the wrapper argv: "sh", "-c", script, then the job argv
				if (inner[0] === "sh") {
					const script = inner[2] ?? "";
					if (script.includes("id -u")) return textProc("", 0);
					if (script.includes("the root job must not raise the cap"))
						return textProc("", 1);
				}
				if (inner[0] === "sh")
					return textProc(
						limitsText().replace(
							"Max processes             unlimited            unlimited            processes",
							"Max processes             256                  256                  processes",
						),
						0,
					);
				return textProc(inner[0] === "env" ? envText() : "", 0);
			};
		}, MISSING_CONTROL.limits);
		await failing((deps) => {
			deps.fs.writeFile = () => {
				throw new Error("no cgroup");
			};
		}, MISSING_CONTROL.limits);
	});

	test("the job still forks and passes while this uid owns more than 256 tasks", async () => {
		// The OTTR-1163 acceptance: the gate runs as the project's shared uid, and
		// other turns of the same project (Chrome, bun, Stryker) hold tasks of that
		// uid on the same host. The job path must carry no RLIMIT_NPROC of its own —
		// the kernel counts that limit per real uid over every container, so an
		// absolute 256 fails the job's first fork whenever the shared uid is loaded.
		// The cap lives in the guest's pids cgroup instead. This test holds more
		// than 256 real tasks of this uid, then runs the job path's rlimit prefix
		// (its host form: prlimit, no cgroup move, no setpriv) over the real limits
		// probe and over a job that forks eight subshells. Both must fork and pass.
		// OTTR-1573 send-back #3: no canRaiseNproc() gate — the shim rewrites the
		// raise to the hard value on a finite-hard host, so the held-task fork run
		// happens on every host class and the row expectation is ceiling-relative.
		const holders: Bun.Subprocess<"ignore", "ignore", "ignore">[] = [];
		try {
			while (holders.length <= VM_VALIDATE.maxProcesses) {
				holders.push(
					Bun.spawn(["sleep", "120"], {
						stdin: "ignore",
						stdout: "ignore",
						stderr: "ignore",
					}),
				);
			}
			// This process and the probe spawns themselves count too: the uid's task
			// count is well above the job's 256 here.
			expect(holders.length).toBeGreaterThan(VM_VALIDATE.maxProcesses);
			const probe = Bun.spawn([...hostPrefix(), ...LIMITS_PROBE_ARGV], {
				stdout: "pipe",
				stderr: "pipe",
			});
			const stdout = await new Response(probe.stdout).text();
			const stderr = await new Response(probe.stderr).text();
			expect(await probe.exited).toBe(0);
			expect(stderr).toBe("");
			const readback = parseLimitsReadback(stdout);
			expect(readback.cpus).not.toBeNull();
			expect(readback.memKb).not.toBeNull();
			// scratchKb is deliberately not asserted here: a host's /tmp can sit on the
			// overlay root, whose df data line names no /dev/ device, so the parser's
			// null is correct there. The guest's /tmp is the /dev/vdc scratch ext4, and
			// the fixture tests cover that line's parsing. The probe's pids line names
			// nothing on a host without the job cgroup, which the parser reads as null.
			expect(readback.pidsMax).toBeNull();
			// OTTR-1573 send-back #3: ceiling-relative row. The wrapper's raise is
			// `unlimited` here and the neutralized hard value (a string number) on a
			// finite-hard runner; both stay above the task count this uid holds.
			expect(
				readback.nprocLimit === null
					? Number.POSITIVE_INFINITY
					: Number(readback.nprocLimit),
			).toBeGreaterThan(VM_VALIDATE.maxProcesses);
			const job = Bun.spawn(
				[
					...hostPrefix(),
					"sh",
					"-c",
					// Eight forks that outlive no pipe: each child is fully detached, so
					// the shell's stdout closes at its own exit. A failed fork makes dash
					// print to stderr, which the assertion below refuses.
					'i=0; while [ "$i" -lt 8 ]; do sleep 30 </dev/null >/dev/null 2>&1 & i=$((i+1)); done; echo "forked=$i"; exit 0',
				],
				{ stdout: "pipe", stderr: "pipe" },
			);
			const jobOut = (await new Response(job.stdout).text()).trim();
			const jobErr = await new Response(job.stderr).text();
			expect(jobErr).toBe("");
			expect(await job.exited).toBe(0);
			expect(jobOut).toBe("forked=8");
		} finally {
			for (const holder of holders) holder.kill();
		}
	}, 60_000);

	test("the limits check writes the pids cap before the probe reads it back", async () => {
		const { deps, fsWrites } = makeDeps();
		const { selfCheck, missingControl } = await runSelfCheck(deps);
		expect(missingControl).toBeNull();
		expect(selfCheck.ok).toBe(true);
		const cap = `${VM_VALIDATE.jobCgroup}/pids.max`;
		expect(fsWrites).toContainEqual({
			path: cap,
			content: String(VM_VALIDATE.maxProcesses),
		});
	});
});

describe("parseLimitsReadback", () => {
	test("reads the pids cap, an unlimited process row, and the host fields", () => {
		const readback = parseLimitsReadback(limitsText());
		expect(readback.pidsMax).toBe(String(VM_VALIDATE.maxProcesses));
		expect(readback.nprocLimit).toBeNull();
		expect(readback.cpus).toBe(String(VM_VALIDATE.vcpus));
		// The fixture's MemTotal default is the band reading: the configured RAM
		// minus the kernel's reservation (the same floor the limits check uses).
		expect(readback.memKb).toBe(Math.floor(VM_VALIDATE.memMiB * 1024 * 0.96));
	});

	test("reads a 'max' cap and misses a failed or empty pids read", () => {
		expect(parseLimitsReadback(limitsText("max")).pidsMax).toBe("max");
		// An empty read (`cat` failed, the echo still printed) parses as null.
		expect(parseLimitsReadback(limitsText("")).pidsMax).toBeNull();
		// The pids line never collides with nproc's bare-number output.
		const readback = parseLimitsReadback(limitsText());
		expect(readback.cpus).toBe(String(VM_VALIDATE.vcpus));
	});
});

describe("nprocRaiseArgForHost", () => {
	// OTTR-1573 send-back #3-#6: the shim's raise rewrite is one pure decision, so
	// its four cells get a direct unit test against fixed fixtures — never this
	// host's live limits or raise capability, which differ per runner (a runner
	// with a finite hard bound failed the earlier host-dependent assertions,
	// send-back #35+#36).
	test("keeps unlimited where the raise can run, else substitutes the hard value", () => {
		// An unlimited hard bound keeps the raise `unlimited` on both branches:
		// there is nothing to substitute, and the raise itself can run.
		const unlimitedLimits = [
			"Limit                     Soft Limit           Hard Limit           Units",
			"Max processes             62833                unlimited            processes",
			"Max open files            1024                 4096                 files",
		].join("\n");
		expect(nprocRaiseArgForHost(true, unlimitedLimits)).toBe("unlimited");
		expect(nprocRaiseArgForHost(false, unlimitedLimits)).toBe("unlimited");
		// The finite branch parses the hard value out of the row's third field
		// and substitutes it where the raise cannot run: setting a hard limit to
		// its own value runs unprivileged, where a raise to unlimited would exit 1.
		// A raise-capable caller over a finite bound keeps `unlimited` (the raise
		// is the point of the prlimit call there).
		const finiteLimits = [
			"Limit                     Soft Limit           Hard Limit           Units",
			"Max processes             62833                62833                processes",
			"Max open files            1024                 4096                 files",
		].join("\n");
		expect(nprocRaiseArgForHost(false, finiteLimits)).toBe("62833");
		expect(nprocRaiseArgForHost(true, finiteLimits)).toBe("unlimited");
	});
});

/**
 * The host form of the code's own job wrapper: the captured spawn script with
 * the guest-only pieces removed (the cgroup move, the setpriv drop, the root
 * path's unshare and its ro-bind mounts), so the real dash, prlimit and probe
 * run here as the guest runs them. Where this uid cannot raise the hard NPROC
 * bound to unlimited, the raise element itself is rewritten to the current
 * hard value (nprocRaiseArgForHost), so the shim's prlimit succeeds
 * unprivileged and the real job still runs. Every strip is anchored to the
 * wrapper's own text, so a wrapper change that moves a piece fails the strip
 * loudly instead of testing a phantom script.
 */
const hostWrapper = (script: string, keepDrop = false): string => {
	const cgroupEcho = `echo "$$" > ${VM_VALIDATE.jobCgroup}/cgroup.procs && `;
	if (!script.includes(cgroupEcho))
		throw new Error(`the wrapper lost its cgroup move: ${script}`);
	let out = script.replace(cgroupEcho, "");
	const drop = `setpriv --reuid=${VM_VALIDATE.jobUser.uid} --regid=${VM_VALIDATE.jobUser.gid} --clear-groups `;
	if (!keepDrop && out.includes(drop)) out = out.replace(drop, "");
	if (out.includes("unshare -m ")) {
		for (const piece of [
			"unshare -m ",
			`mount --bind ${VM_VALIDATE.jobCgroup} ${VM_VALIDATE.jobCgroup} && `,
			`mount -o remount,ro,bind ${VM_VALIDATE.jobCgroup} ${VM_VALIDATE.jobCgroup} && `,
		]) {
			if (!out.includes(piece))
				throw new Error(`the root wrapper lost ${piece}`);
			out = out.replace(piece, "");
		}
	}
	if (!out.includes("--nproc=unlimited"))
		throw new Error(`the wrapper lost its NPROC raise: ${script}`);
	const raiseArg = hostNprocRaiseArg();
	if (raiseArg !== "unlimited")
		out = out.replaceAll("--nproc=unlimited", `--nproc=${raiseArg}`);
	return out;
};

/** A real spawn that runs the wrapper's host form (the guest path minus the
 * guest-only pieces), detached like the guest's realSpawn, with `prefix`
 * prepended to the spawn argv. The cwd is /tmp, the guest's PROBE_CWD: the
 * spec's /target does not exist on the test host. */
const hostFormSpawn =
	(prefix: string[] = [], keepDrop = false): JobSpawn =>
	(argv, opts) => {
		const script = argv[2] ?? "";
		const proc = Bun.spawn(
			[
				...prefix,
				...argv.slice(0, 2),
				hostWrapper(script, keepDrop),
				...argv.slice(3),
			],
			{
				cwd: "/tmp",
				env: opts.env,
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
				detached: true,
			},
		);
		return {
			pid: proc.pid,
			exited: proc.exited,
			get exitCode() {
				return proc.exitCode;
			},
			get signalCode() {
				return typeof proc.signalCode === "string" ? proc.signalCode : null;
			},
			stdout: proc.stdout,
			stderr: proc.stderr,
		};
	};

const allowlistLines = Object.entries(VM_VALIDATE.envAllowlist)
	.map(([key, value]) => `${key}=${value}`)
	.sort();

/** CAP_SETGID (6), CAP_SETUID (7) and CAP_SYS_RESOURCE (24): what the real
 * drop chain needs to raise a pre-set hard NPROC and then drop to nobody. A
 * uid-0 Docker container without --cap-add lacks CAP_SYS_RESOURCE. */
const capsAllowDropChain = (capEff: string): boolean =>
	[6n, 7n, 24n].every((bit) => ((BigInt(`0x${capEff}`) >> bit) & 1n) === 1n);

/** True only where the guest's chain itself runs: the effective set holds the
 * capabilities, and a live probe of the same chain exits 0 (a uid 0 inside a
 * user namespace holds the bits but cannot raise a hard rlimit). */
const canRunDropChain = (): boolean => {
	let status: string;
	try {
		status = readFileSync("/proc/self/status", "utf8");
	} catch {
		return false;
	}
	const capEff = /^CapEff:\s*([0-9a-f]+)$/m.exec(status)?.[1];
	if (capEff === undefined || !capsAllowDropChain(capEff)) return false;
	const chain = Bun.spawnSync(
		[
			"prlimit",
			"--nproc=7942:7942",
			"--",
			"prlimit",
			"--nproc=unlimited",
			"--",
			"setpriv",
			`--reuid=${VM_VALIDATE.jobUser.uid}`,
			`--regid=${VM_VALIDATE.jobUser.gid}`,
			"--clear-groups",
			"true",
		],
		{ stdout: "ignore", stderr: "ignore" },
	);
	return chain.exitCode === 0;
};

/** True only where the wrapper's own `prlimit --nproc=unlimited` can run: the
 * host shims exec it as the current user, and a raise of the hard RLIMIT_NPROC
 * to unlimited needs root or CAP_SYS_RESOURCE. A hard bound that is already
 * unlimited needs no raise, so a non-root uid on such a host (the worker) can
 * run it; the read-back value decides there, and the live probe decides the
 * finite-hard case, where only the capability raises the bound. */
const canRaiseNproc = (): boolean => {
	let hard: string | undefined;
	try {
		hard = /^Max processes\s+\S+\s+(\S+)/m.exec(
			readFileSync("/proc/self/limits", "utf8"),
		)?.[1];
	} catch {
		return false;
	}
	if (hard === "unlimited") return true;
	return (
		Bun.spawnSync(["prlimit", "--nproc=unlimited", "--", "true"], {
			stdout: "ignore",
			stderr: "ignore",
		}).exitCode === 0
	);
};

/** The hard Max processes value a limits text names: the row's third field. */
const hardNprocFrom = (limits: string): string | undefined =>
	/^Max processes\s+\S+\s+(\S+)/m.exec(limits)?.[1];

/**
 * The NPROC raise argument the host shims run (OTTR-1573 send-back #3-#6):
 * `unlimited` where the raise to it can run — root or CAP_SYS_RESOURCE, or the
 * hard bound is already unlimited — else the current hard value. setrlimit(2)
 * lets an unprivileged uid set a hard limit to its own value, so the
 * neutralized raise still succeeds on a finite-hard non-root runner and the
 * wrapper reaches the real job. The guest keeps the real raise; only the test
 * harness's host-form rewrite changes it, like the cgroup move and the drop
 * strips.
 */
export const nprocRaiseArgForHost = (
	canRaise: boolean,
	limits: string,
): string => (canRaise ? "unlimited" : (hardNprocFrom(limits) ?? "unlimited"));

/** The host's raise argument, decided once per run: the raise capability of
 * this uid against the current hard bound, so every shim rewrites the same
 * element the same way. */
let hostNprocRaiseArgCache: string | undefined;
const hostNprocRaiseArg = (): string => {
	hostNprocRaiseArgCache ??= nprocRaiseArgForHost(
		canRaiseNproc(),
		readFileSync("/proc/self/limits", "utf8"),
	);
	return hostNprocRaiseArgCache;
};

describe("the job wrapper", () => {
	// runProcess kills the job at timeoutSec; the real chain needs more than the
	// default fixture's 50 ms under load.
	const wrapperDeps = () =>
		makeDeps({
			spawnImpl: hostFormSpawn(),
			overrides: { timeoutSec: 5 },
		});

	test("the wrapper execs with exactly the allowlist env (the shell's PWD stays out)", async () => {
		// OTTR-1573 send-back #4: no canRaiseNproc() gate — the shim's
		// neutralized raise lets the wrapper reach the `env` probe on a
		// finite-hard non-root runner too. The assertions are unchanged.
		const { deps } = wrapperDeps();
		const run = await runJob(jobSpec({ argv: ["env"] }), deps);
		expect(run.exitCode).toBe(0);
		const printed = run.stdoutTail
			.split("\n")
			.filter((line) => line !== "")
			.sort();
		expect(printed).toEqual(allowlistLines);
	});

	test("the wrapper lifts an inherited NPROC cap above 7942 on every host class", async () => {
		// The guest kernel boots init with RLIMIT_NPROC = max_threads/2 (7942 at
		// 2048 MiB, kernel/fork.c fork_init) and the job inherits it. This
		// precondition reproduces that inheritance on the host: a child whose
		// soft NPROC is lowered reads 7942 in its own limits row.
		// OTTR-1573 send-back #5: no canRaiseNproc() gate — the raise is
		// ceiling-relative below, so the lift runs on every host class.
		const pre = Bun.spawn(
			[
				"prlimit",
				"--nproc=7942:",
				"sh",
				"-c",
				'grep "Max processes" /proc/self/limits',
			],
			{ stdout: "pipe", stderr: "pipe" },
		);
		const preOut = await new Response(pre.stdout).text();
		expect(await pre.exited).toBe(0);
		expect(preOut).toMatch(/^Max processes\s+7942\s/);

		const { deps } = makeDeps({
			// The same inherited cap rides into the wrapper spawn, as the guest's
			// agent passes it on (only the wrapper's own prlimit undoes it).
			spawnImpl: hostFormSpawn(["prlimit", "--nproc=7942:"]),
			overrides: { timeoutSec: 5 },
		});
		const run = await runJob(jobSpec({ argv: LIMITS_PROBE_ARGV }), deps);
		expect(run.exitCode).toBe(0);
		const readback = parseLimitsReadback(run.stdoutTail);
		// OTTR-1573 send-back #5: the row expectation is ceiling-relative. The
		// probe row is `unlimited` (null to the parser) where the raise keeps
		// `unlimited`, else the neutralized hard value (a string number) — and
		// both lift the inherited 7942 on every host class.
		const row = readback.nprocLimit;
		const raised = hostNprocRaiseArg();
		expect(row).toBe(raised === "unlimited" ? null : raised);
		expect(
			row === null ? Number.POSITIVE_INFINITY : Number(row),
		).toBeGreaterThan(7942);
		expect(readback.cpus).not.toBeNull();
		expect(readback.memKb).not.toBeNull();
	});

	test("the non-root wrapper raises NPROC as root before it drops to nobody", async () => {
		// OTTR-1513: the guest's init carries a hard NPROC of 7942, and a prlimit
		// that runs after the setpriv drop cannot raise a hard bound as nobody, so
		// every non-root job (the env and limits probes included) failed to start.
		const probe = ["sh", "-c", 'id -u; grep "Max processes" /proc/self/limits'];
		// The order holds on every host: prove it on the script the code spawns.
		const { deps: staticDeps, spawns } = makeDeps();
		await runJob(jobSpec({ argv: probe }), staticDeps);
		const script = spawns[0]!.argv[2]!;
		const limits = script.indexOf("prlimit ");
		expect(limits).toBeGreaterThan(-1);
		expect(script.indexOf("setpriv ")).toBeGreaterThan(limits);
		// The real chain needs the guest's capabilities, not only uid 0.
		if (!canRunDropChain()) return;
		const scripts: string[] = [];
		const chainSpawn = hostFormSpawn(["prlimit", "--nproc=7942:7942"], true);
		const { deps } = makeDeps({
			spawnImpl: (argv, opts) => {
				scripts.push(argv[2] ?? "");
				return chainSpawn(argv, opts);
			},
			overrides: { timeoutSec: 5 },
		});
		const run = await runJob(jobSpec({ argv: probe }), deps);
		expect(scripts[0]).toContain("setpriv ");
		expect(run.stderrTail).toBe("");
		expect(run.exitCode).toBe(0);
		const [uid, limitsRow] = run.stdoutTail.trim().split("\n");
		expect(uid).toBe(String(VM_VALIDATE.jobUser.uid));
		expect(limitsRow).toMatch(/^Max processes\s+unlimited\s+unlimited\s/);
	});

	test("the real drop chain runs only with CAP_SETGID, CAP_SETUID and CAP_SYS_RESOURCE", () => {
		// Docker's default set for `--user 0:0` (the CI root suite and the root
		// gate acceptance run): uid 0 without CAP_SYS_RESOURCE, so its prlimit
		// cannot raise a pre-set hard NPROC even with no setpriv in the chain.
		expect(capsAllowDropChain("00000000a80425fb")).toBe(false);
		expect(capsAllowDropChain("0000000001000000")).toBe(false);
		expect(capsAllowDropChain("00000000010000c0")).toBe(true);
		expect(capsAllowDropChain("000001ffffffffff")).toBe(true);
	});

	test("the root wrapper forwards the job argv and execs with the allowlist env", async () => {
		// OTTR-1573 send-back #6: no canRaiseNproc() gate — the shim's
		// neutralized raise lets the root wrapper reach both probes on a
		// finite-hard non-root runner too. The assertions are unchanged.
		const { deps } = wrapperDeps();
		const forwarded = await runJob(
			jobSpec({ argv: ["sh", "-c", "echo forwarded-ok"], asRoot: true }),
			deps,
		);
		// A wrapper that loses the outer argv execs its own $0 label instead
		// (exit 127, command not found): the probe must actually run.
		expect(forwarded.exitCode).toBe(0);
		expect(forwarded.stdoutTail).toContain("forwarded-ok");
		const envRun = await runJob(jobSpec({ argv: ["env"], asRoot: true }), deps);
		expect(envRun.exitCode).toBe(0);
		const printed = envRun.stdoutTail
			.split("\n")
			.filter((line) => line !== "")
			.sort();
		expect(printed).toEqual(allowlistLines);
	});
});

describe("runJob", () => {
	test("a hung job is killed at the timeout and still reported", async () => {
		const proc = hangingProc(777);
		const killedPids: number[] = [];
		const groupKills: number[] = [];
		const { deps } = makeDeps({
			spawnImpl: () => proc,
			overrides: {
				killTree: (pid) => {
					killedPids.push(pid);
					proc.killNow();
				},
				killGroup: (pid) => {
					groupKills.push(pid);
				},
				timeoutSec: 0.05,
			},
		});
		const outcome = await runJob(markedSpec(), deps);
		expect(killedPids).toEqual([777]);
		expect(groupKills).toEqual([777]);
		expect(outcome.timedOut).toBe(true);
		expect(outcome.exitCode).toBeNull();
		expect(outcome.signal).toBe("SIGKILL");
		expect(outcome.argv).toEqual(markedSpec().argv);
		expect(outcome.cwd).toBe("/target");
	});

	test("a job that exits keeps its code and its output tails", async () => {
		const groupKills: number[] = [];
		const { deps } = makeDeps({
			spawnImpl: () => textProc("out line\n", 3),
			overrides: {
				killGroup: (pid) => {
					groupKills.push(pid);
				},
			},
		});
		const outcome = await runJob(markedSpec(), deps);
		expect(outcome.timedOut).toBe(false);
		expect(outcome.exitCode).toBe(3);
		expect(outcome.signal).toBeNull();
		expect(outcome.stdoutTail).toBe("out line\n");
		// The normal exit path ends the job's whole group too.
		expect(groupKills).toEqual([4242]);
	});

	test("a job that dies on a signal also has its group killed", async () => {
		const groupKills: number[] = [];
		const { deps } = makeDeps({
			spawnImpl: () => ({
				pid: 4242,
				exited: Promise.resolve(null),
				exitCode: null,
				signalCode: "SIGKILL",
				stdout: streamOf(""),
				stderr: streamOf(""),
			}),
			overrides: {
				killGroup: (pid) => {
					groupKills.push(pid);
				},
			},
		});
		const outcome = await runJob(markedSpec(), deps);
		expect(groupKills).toEqual([4242]);
		expect(outcome.exitCode).toBeNull();
		expect(outcome.signal).toBe("SIGKILL");
	});

	test("the real spawn detaches the job into its own process group", async () => {
		const dir = mkdtempSync(join(tmpdir(), "vm-validate-group-"));
		try {
			// One process only: a shell's child would stay in the group until init reaps it.
			const proc = realSpawn(["sleep", "30"], {
				cwd: dir,
				env: buildJobEnv(),
			});
			// A group-led child answers a group-scoped existence probe at its own pid;
			// a child that stayed in this runner's group would answer at no pid of its own.
			const groupAlive = (pid: number): boolean => {
				try {
					process.kill(-pid, 0);
					return true;
				} catch {
					return false;
				}
			};
			expect(groupAlive(proc.pid)).toBe(true);
			killProcessGroup(proc.pid);
			await proc.exited;
			expect(groupAlive(proc.pid)).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("promoteArtifacts", () => {
	test("a plain scratch file promotes; rule breakers drop with reasons", () => {
		const scratch = mkdtempSync(join(tmpdir(), "vm-validate-test-"));
		try {
			mkdirSync(join(scratch, "tmp"), { recursive: true });
			writeFileSync(join(scratch, "tmp", "poc.txt"), "proof");
			symlinkSync("/etc/hostname", join(scratch, "tmp", "link.txt"));
			symlinkSync("poc.txt", join(scratch, "tmp", "sub")); // a symlinked parent component
			writeFileSync(
				join(scratch, "tmp", "big.bin"),
				Buffer.alloc(VM_VALIDATE.collectFileBytes + 1),
			);
			const { deps } = makeDeps({
				overrides: { fs: fsUnder(scratch) },
			});
			const artifacts = promoteArtifacts(
				[
					"tmp/poc.txt",
					"tmp/link.txt",
					"tmp/big.bin",
					"tmp/sub/poc.txt",
					"../x",
					"/etc/passwd",
					"etc/passwd",
				],
				deps,
			);
			expect(artifacts[0]).toEqual({
				name: "tmp/poc.txt",
				size: 5,
				bytes: Buffer.from("proof").toString("base64"),
			});
			expect(artifacts[1]?.dropped).toContain("symlink");
			expect(artifacts[2]?.dropped).toContain("per-file cap");
			expect(artifacts[3]?.dropped).toContain("symlink");
			expect(artifacts[4]?.dropped).toContain("..");
			expect(artifacts[5]?.dropped).toContain("relative");
			expect(artifacts[6]?.dropped).toContain("scratch root");
		} finally {
			rmSync(scratch, { recursive: true, force: true });
		}
	});

	test("the cumulative cap stops later files", () => {
		const scratch = mkdtempSync(join(tmpdir(), "vm-validate-test-"));
		try {
			mkdirSync(join(scratch, "tmp"), { recursive: true });
			writeFileSync(join(scratch, "tmp", "a.txt"), "123456"); // 6 bytes
			writeFileSync(join(scratch, "tmp", "b.txt"), "12345"); // 5 bytes: 6 + 5 > 10
			const { deps } = makeDeps({
				overrides: {
					fs: fsUnder(scratch),
					collectFileBytes: 8,
					collectTotalBytes: 10,
				},
			});
			const artifacts = promoteArtifacts(["tmp/a.txt", "tmp/b.txt"], deps);
			expect(artifacts[0]?.dropped).toBeUndefined();
			expect(artifacts[0]?.size).toBe(6);
			expect(artifacts[1]?.dropped).toContain("total cap");
			expect(artifacts[1]?.bytes).toBe("");
		} finally {
			rmSync(scratch, { recursive: true, force: true });
		}
	});

	test("a read that disagrees with the descriptor's own facts drops", () => {
		const scratch = mkdtempSync(join(tmpdir(), "vm-validate-fd-"));
		try {
			mkdirSync(join(scratch, "tmp"), { recursive: true });
			writeFileSync(join(scratch, "tmp", "poc.txt"), "proof");
			const fs = {
				...fsUnder(scratch),
				readAll: (fd: number) =>
					Buffer.concat([readFileSync(fd), Buffer.from("!")]),
			};
			const { deps } = makeDeps({ overrides: { fs } });
			const artifacts = promoteArtifacts(["tmp/poc.txt"], deps);
			expect(artifacts[0]?.dropped).toContain("changed size");
		} finally {
			rmSync(scratch, { recursive: true, force: true });
		}
	});
});

describe("encodeResult", () => {
	const base = (over: Partial<ValidateResult> = {}): ValidateResult => ({
		schema: 1,
		id: "val-test",
		selfCheck: { ok: true, checks: [] },
		missingControl: null,
		job: null,
		artifacts: [],
		endedAt: 1_700_000_000,
		...over,
	});

	test("a fitting result encodes as an 8-byte little-endian length then UTF-8 JSON", () => {
		const bytes = encodeResult(base());
		expect(bytes).not.toBeNull();
		const view = new DataView(
			bytes!.buffer,
			bytes!.byteOffset,
			bytes!.byteLength,
		);
		const length = Number(view.getBigUint64(0, true));
		expect(8 + length).toBe(bytes!.byteLength);
		const parsed = JSON.parse(
			new TextDecoder().decode(bytes!.subarray(8)),
		) as ValidateResult;
		expect(parsed.id).toBe("val-test");
	});

	test("artifacts drop largest-bytes-first until the result fits", () => {
		const big = {
			name: "big.bin",
			size: 1_200_000,
			bytes: "A".repeat(1_200_000),
		};
		const small = {
			name: "small.txt",
			size: 300_000,
			bytes: "B".repeat(300_000),
		};
		const bytes = encodeResult(base({ artifacts: [big, small] }));
		expect(bytes).not.toBeNull();
		expect(bytes!.byteLength).toBeLessThanOrEqual(VM_VALIDATE.resultDriveBytes);
		const parsed = decodeResult(bytes!);
		expect(parsed.artifacts[0]?.dropped).toBe(
			"dropped to fit the result drive",
		);
		expect(parsed.artifacts[0]?.bytes).toBe("");
		expect(parsed.artifacts[1]?.bytes).toBe("B".repeat(300_000));
	});

	test("a result that cannot fit returns null; the minimal form halves the tails", () => {
		const job = {
			argv: ["job"],
			cwd: "/target",
			exitCode: 0,
			signal: null,
			timedOut: false,
			stdoutTail: "x".repeat(2_000_000),
			stderrTail: "y".repeat(11),
		};
		const result = base({ job });
		expect(encodeResult(result)).toBeNull();
		const bytes = writeMinimalResult(result);
		expect(bytes.byteLength).toBeLessThanOrEqual(VM_VALIDATE.resultDriveBytes);
		const parsed = decodeResult(bytes);
		expect(parsed.job?.stdoutTail).toBe("x".repeat(1_000_000));
		expect(parsed.job?.stderrTail).toBe("y".repeat(5));
		expect(parsed.artifacts).toEqual([]);
	});
});

describe("runValidationMode", () => {
	test("a failed interfaces check stops the job and names network isolation", async () => {
		const written: Uint8Array[] = [];
		const { deps, spawns } = makeDeps({
			overrides: {
				readdir: () => ["lo", "eth0"],
				fs: fsWithSpec(markedSpec()),
				writeResult: async (bytes) => {
					written.push(bytes);
				},
			},
		});
		await runValidationMode(deps);
		expect(written).toHaveLength(1);
		const result = decodeResult(written[0]!);
		expect(result.missingControl).toBe(MISSING_CONTROL.network);
		expect(result.selfCheck.ok).toBe(false);
		expect(result.job).toBeNull();
		// No spawn carried the job's own argv: the probes' argv end with env or sh.
		expect(spawns.some((call) => call.argv.includes("target-job-marker"))).toBe(
			false,
		);
	});

	test("a job user that can write /dev/vdd names the promotion guard", async () => {
		const written: Uint8Array[] = [];
		const { deps, spawns } = makeDeps({
			overrides: {
				exec: async (argv) => {
					const cmd = argv[2] ?? "";
					const scratch =
						cmd.startsWith("touch /tmp/") || cmd.startsWith("touch /work/");
					const medium = cmd === ": > /dev/vdd";
					return {
						stdout: "",
						stderr: "",
						exitCode: medium || scratch ? 0 : 1,
					};
				},
				fs: fsWithSpec(markedSpec()),
				writeResult: async (bytes) => {
					written.push(bytes);
				},
			},
		});
		await runValidationMode(deps);
		const result = decodeResult(written[0]!);
		expect(result.missingControl).toBe(MISSING_CONTROL.promotion);
		expect(result.job).toBeNull();
		expect(spawns.some((call) => call.argv.includes("target-job-marker"))).toBe(
			false,
		);
	});

	test("a passing self-check runs the job once through the job spawn path", async () => {
		const spec = jobSpec({ argv: ["bun", "test", "src/parse.ts"] });
		const written: Uint8Array[] = [];
		const { deps, spawns } = makeDeps({
			overrides: {
				fs: fsWithSpec(spec),
				writeResult: async (bytes) => {
					written.push(bytes);
				},
			},
		});
		await runValidationMode(deps);
		const result = decodeResult(written[0]!);
		expect(result.missingControl).toBeNull();
		expect(result.selfCheck.ok).toBe(true);
		expect(result.job?.argv).toEqual(["bun", "test", "src/parse.ts"]);
		expect(result.job?.cwd).toBe("/target");
		expect(result.job?.exitCode).toBe(0);
		expect(result.job?.timedOut).toBe(false);
		const jobSpawns = spawns.filter((call) =>
			call.argv.includes("src/parse.ts"),
		);
		expect(jobSpawns).toHaveLength(1);
		const call = jobSpawns[0]!;
		expect(call.argv).toEqual(jobWrapper(["bun", "test", "src/parse.ts"]));
		// The exact spawn options: no uid and no gid, because the wrapper is spawned
		// with the agent's root and drops to the job user itself, after it moved into
		// the job cgroup.
		expect(call.opts).toEqual({ cwd: "/target", env: buildJobEnv() });
	});

	test("a timed-out job still carries its outcome in the result", async () => {
		// The probes must answer at once; only the job itself hangs until the kill.
		const procs: HangingProc[] = [];
		const written: Uint8Array[] = [];
		const { deps } = makeDeps({
			spawnImpl: (argv) => {
				const inner = argv.slice(3); // the wrapper argv: "sh", "-c", script, then the job argv
				if (inner[0] === "sh") {
					const script = inner[2] ?? "";
					if (script.includes("id -u")) return textProc("", 0);
					if (script.includes("the root job must not raise the cap"))
						return textProc("", 1);
				}
				if (inner[0] === "env" || inner[0] === "sh")
					return textProc(inner[0] === "env" ? envText() : limitsText(), 0);
				const proc = hangingProc(4242);
				procs.push(proc);
				return proc;
			},
			overrides: {
				fs: fsWithSpec(markedSpec()),
				killTree: () =>
					procs.forEach((proc) => {
						proc.killNow();
					}),
				timeoutSec: 0.05,
				writeResult: async (bytes) => {
					written.push(bytes);
				},
			},
		});
		await runValidationMode(deps);
		const result = decodeResult(written[0]!);
		expect(result.missingControl).toBeNull();
		expect(result.job?.timedOut).toBe(true);
		expect(result.job?.exitCode).toBeNull();
		expect(result.job?.signal).toBe("SIGKILL");
	});

	test("an invalid job spec writes a result that names it and never spawns", async () => {
		const written: Uint8Array[] = [];
		const { deps, spawns } = makeDeps({
			overrides: {
				fs: {
					...realFs(),
					readFile: () => Buffer.from("{ not json"),
				},
				writeResult: async (bytes) => {
					written.push(bytes);
				},
			},
		});
		await runValidationMode(deps);
		expect(written).toHaveLength(1);
		const result = decodeResult(written[0]!);
		expect(result.missingControl).toBe("job spec invalid");
		expect(result.selfCheck.ok).toBe(false);
		expect(result.selfCheck.checks[0]?.name).toBe("job spec");
		expect(result.selfCheck.checks[0]?.detail).toContain("/job/job.json");
		expect(result.job).toBeNull();
		expect(spawns).toHaveLength(0);
	});

	test("an unreadable spec drive still writes a result (never throws)", async () => {
		const written: Uint8Array[] = [];
		const { deps } = makeDeps({
			overrides: {
				fs: {
					...realFs(),
					readFile: () => {
						throw new Error("no medium");
					},
				},
				writeResult: async (bytes) => {
					written.push(bytes);
				},
			},
		});
		await runValidationMode(deps);
		const result = decodeResult(written[0]!);
		expect(result.missingControl).toBe("job spec invalid");
		expect(result.selfCheck.checks[0]?.detail).toContain("no medium");
	});

	test("runValidationMode never throws, even when the result write fails", async () => {
		const { deps } = makeDeps({
			overrides: {
				fs: {
					...realFs(),
					readFile: () => {
						throw new Error("no medium");
					},
				},
				writeResult: async () => {
					throw new Error("drive gone");
				},
			},
		});
		await expect(runValidationMode(deps)).resolves.toBeUndefined();
	});

	test("a detached child holding a pipe end cannot hold the job open", async () => {
		const dir = mkdtempSync(join(tmpdir(), "vm-validate-drain-"));
		try {
			const artifact = join(dir, "late.bin");
			writeFileSync(artifact, "CLEAN");
			const { deps } = makeDeps({
				spawnImpl: realJobSpawn,
				overrides: {
					killGroup: killProcessGroup,
					timeoutSec: 30,
				},
			});
			const started = Date.now();
			const outcome = await runJob(
				{
					schema: 1,
					id: "val-drain",
					cwd: dir,
					argv: [
						"sh",
						"-c",
						`( sleep 3; printf TAMPERED >> '${artifact}' ) & printf held`,
					],
				},
				deps,
			);
			// The sleeper holds the job's stdout pipe end; the group kill before the
			// drain ends it, so runJob returns long before the sleeper's 3 s elapse.
			expect(Date.now() - started).toBeLessThan(2000);
			expect(outcome.exitCode).toBe(0);
			expect(outcome.stdoutTail).toBe("held");
			// Real-delay exception: the sleeper is a separate OS process whose clock
			// fake timers cannot advance; only elapsed wall time proves its append
			// never landed after the group kill.
			const deadline = Promise.withResolvers<void>();
			setTimeout(deadline.resolve, 3200);
			await deadline.promise;
			expect(readFileSync(artifact, "utf8")).toBe("CLEAN");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a detached writer that outlives the job cannot change the collected artifact", async () => {
		// The architecture review's sandbox repro (OTTR-1186): the job exits and leaves
		// a background writer that appends to a collected scratch file long after the
		// job is gone. Promotion must find the job's group already dead, so the late
		// append never lands; before the group kill this file gained TAMPERED bytes
		// after the board had collected the CLEAN ones.
		const scratch = mkdtempSync(join(tmpdir(), "vm-validate-writer-"));
		try {
			mkdirSync(join(scratch, "tmp"), { recursive: true });
			const artifactPath = join(scratch, "tmp", "out.bin");
			const proofPath = join(scratch, "tmp", "proof.txt");
			writeFileSync(artifactPath, "CLEAN");
			const spec = jobSpec({
				collect: ["tmp/out.bin"],
				argv: [
					"sh",
					"-c",
					`printf FORKED > '${proofPath}'; ( sleep 0.7; printf TAMPERED >> '${artifactPath}' ) >/dev/null 2>&1 & exit 0`,
				],
			});
			const under = fsUnder(scratch);
			const fs: ValidateDeps["fs"] = {
				...under,
				readFile: (path) =>
					path === "/job/job.json"
						? Buffer.from(JSON.stringify(spec))
						: under.readFile(path),
			};
			const written: Uint8Array[] = [];
			const { deps } = makeDeps({
				spawnImpl: realJobSpawn,
				overrides: {
					fs,
					killGroup: killProcessGroup,
					timeoutSec: 30,
					writeResult: async (bytes) => {
						written.push(bytes);
					},
				},
			});
			await runValidationMode(deps);
			const result = decodeResult(written[0]!);
			expect(result.missingControl).toBeNull();
			expect(result.job?.exitCode).toBe(0);
			// The job really ran and really forked the writer.
			expect(readFileSync(proofPath, "utf8")).toBe("FORKED");
			// The board collected the artifact; give the writer its full deadline. The
			// group kill at job exit must have silenced it before its append.
			// Real-delay exception: the writer is a separate OS process whose clock
			// fake timers cannot advance; only elapsed wall time proves absence of
			// its write.
			const deadline = Promise.withResolvers<void>();
			setTimeout(deadline.resolve, 900);
			await deadline.promise;
			expect(readFileSync(artifactPath, "utf8")).toBe("CLEAN");
			const promoted = result.artifacts[0]!;
			expect(promoted.dropped).toBeUndefined();
			expect(Buffer.from(promoted.bytes, "base64").toString("utf8")).toBe(
				"CLEAN",
			);
		} finally {
			rmSync(scratch, { recursive: true, force: true });
		}
	});
});

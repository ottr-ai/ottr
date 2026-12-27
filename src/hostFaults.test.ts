import { afterAll, describe, expect, test } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import {
	chmodSync,
	chownSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	type Stats,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createDevNullGuard, DEV_NULL_RDEV } from "./devNullGuard.ts";
import {
	type CollectHostFaultsOpts,
	checkLayerIntegrity,
	collectHostFaults,
	createStoreModeWatch,
	fetchHostFaults,
	type HostFaultReport,
	isHostFaultReport,
	STORE_DRIFT_KEEP_MS,
	STUCK_SYNC_MS,
	stuckSyncProcesses,
} from "./hostFaults.ts";
import { serveWorker, WORKER_DONE } from "./workers.ts";

const dirs: string[] = [];
const tempDir = (prefix: string): string => {
	const d = mkdtempSync(join(tmpdir(), prefix));
	dirs.push(d);
	return d;
};
afterAll(() => {
	for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const healthyDevNull = {
	check: () => ({
		broken: false,
		repaired: false,
		keptAs: null,
		notice: null,
		first: false,
	}),
};

// OTTR-1395 acceptance: a full /tmp with a live listener socket in an ended run's
// scratch. The run goes through the real daemon code path (serveWorker) with run
// cgroups off, so the run end kills nothing past omp and the scratch stays; the
// repair then must leave the scratch and the listener alone.
describe("a full /tmp repair with a live listener in an ended run's scratch", () => {
	const beat = () => join(tempDir("hf-run-"), "beat");
	// The descendant: binds a Unix listener inside the run's scratch, inherits the
	// run's stdout (holds the pipes open past the run's exit), beats every 50 ms,
	// ends on the stop file or after 25 s.
	const kidPath = join(tempDir("hf-kid-"), "listener-kid.js");
	writeFileSync(
		kidPath,
		`const net = require("node:net");
const fs = require("node:fs");
const path = require("node:path");
const [beat, stop] = process.argv.slice(2);
const s = net.createServer((c) => c.end("ok"));
s.on("error", () => process.exit(3));
s.listen(path.join(process.env.TMPDIR, "repair.sock"), () => fs.writeFileSync(beat, "1"));
let n = 1;
const t = setInterval(() => {
	if (fs.existsSync(stop)) process.exit(0);
	fs.writeFileSync(beat, String(++n));
}, 50);
setTimeout(() => process.exit(0), 25000);
t.unref();`,
	);
	// The run: starts the detached descendant, waits for its first beat, exits 0.
	const ompPath = join(tempDir("hf-omp-"), "listener-omp.js");
	writeFileSync(
		ompPath,
		`const fs = require("node:fs");
const cp = require("node:child_process");
const [kidPath, beat, stop] = process.argv.slice(2);
const kid = cp.spawn(process.execPath, [kidPath, beat, stop], { detached: true, stdio: ["ignore", "inherit", "inherit"] });
kid.unref();
const deadline = Date.now() + 15000;
while (!fs.existsSync(beat) && Date.now() < deadline) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
process.stdout.write('{"type":"tick"}\\n');
process.exit(0);`,
	);

	const stopFiles: string[] = [];
	afterAll(() => {
		for (const f of stopFiles) writeFileSync(f, "");
	});

	test("after the repair, the listener still accepts a connection", async () => {
		const stop = `${beat()}-stop`;
		stopFiles.push(stop);
		const dir = tempDir("hf-run-");
		const token = "hf-token";
		const server = serveWorker({
			port: 0,
			token,
			ompPath: process.execPath,
			runDrainMs: 300,
			hostFaults: {
				tmpRoot: tempDir("hf-tmp-"),
				statfs: () => ({ freeBytes: 5, totalBytes: 100 }),
				devNull: healthyDevNull,
			},
		});
		try {
			const res = await fetch(`http://127.0.0.1:${server.port}/run`, {
				method: "POST",
				headers: { "content-type": "application/json", "x-otwr-token": token },
				body: JSON.stringify({
					id: "hf-listener",
					argv: [ompPath, kidPath, beat(), stop],
					cwd: dir,
					stdin: "",
					env: {},
				}),
			});
			expect(res.status).toBe(200);
			const lines = (await res.text()).split("\n").filter((l) => l !== "");
			const done = JSON.parse(lines.at(-1) ?? "{}")[WORKER_DONE] as {
				exitCode: number | null;
				stderrTail: string;
				workerNotes?: string[];
			};
			expect(done.exitCode).toBe(0);
			expect(done.workerNotes).toContain(
				"ottr run end: run cgroups are off, so processes the run left behind were not killed; only a run cgroup proves which processes belong to a run",
			);
			expect(
				done.workerNotes?.some((l) =>
					l.startsWith(
						"ottr run end: run cgroups are off, so the worker keeps the scratch dir ",
					),
				),
			).toBe(true);
			// omp's stderr stays exact for classify: only the rare drain-fault line,
			// never the unconditional cleanup notices.
			expect(done.stderrTail).toBe(
				"ottr run end: a process outside the run's kill held the output pipes; the worker closed them\n",
			);
			// The run's entry is gone at run end, so the kept-scratch note is the
			// daemon's own record of the path.
			const kept = /keeps the scratch dir (\S+) \(nothing proves/.exec(
				(done.workerNotes ?? []).join("\n"),
			);
			const scratch = kept?.[1] ?? "";
			expect(scratch).not.toBe("");
			expect(existsSync(scratch)).toBe(true);
			const report = (await (
				await fetch(`http://127.0.0.1:${server.port}/hostfaults`, {
					method: "POST",
					headers: { "x-otwr-token": token },
				})
			).json()) as HostFaultReport;
			expect(report.tmp?.usedRatioBefore).toBeCloseTo(0.95);
			expect(report.tmp?.swept).toEqual([]);
			expect(existsSync(scratch)).toBe(true);
			const reply = Promise.withResolvers<string>();
			const c = connect(join(scratch, "repair.sock"));
			let text = "";
			c.on("data", (d) => {
				text += d.toString();
			});
			c.on("end", () => reply.resolve(text));
			c.on("error", reply.reject);
			expect(await reply.promise).toBe("ok");
		} finally {
			writeFileSync(stop, "");
			server.stop(true);
		}
	}, 30_000);
});

/** Opts that touch nothing of the host: empty fixture /proc, no cgroups, fake
 * /dev/null guard, a statfs at 50% used. */
function baseOpts(
	over: Partial<CollectHostFaultsOpts> = {},
): CollectHostFaultsOpts {
	return {
		procRoot: tempDir("hf-proc-"),
		tmpRoot: tempDir("hf-tmp-"),
		statfs: () => ({ freeBytes: 50, totalBytes: 100 }),
		removeEndedScratch: () => [],
		runLimits: { enabled: true, reason: null },
		runsCgroupDir: null,
		liveCgroups: new Set(),
		devNull: healthyDevNull,
		host: "w1",
		...over,
	};
}

describe("worker /tmp above 90%", () => {
	const now = Date.now();
	const fourHoursAgo = (now - 4 * 60 * 60_000) / 1000;
	/** A /tmp that holds what looks like an ended run's scratch by every name, age
	 * and marker rule: a `run-*` dir, 4 h quiet, with a 4 h old `.live` marker. */
	const setup = (): { tmpRoot: string; looksEnded: string; other: string } => {
		const tmpRoot = tempDir("hf-tmp-");
		const looksEnded = join(tmpRoot, "run-ended-abc123");
		mkdirSync(looksEnded);
		writeFileSync(join(looksEnded, "big.bin"), "12345");
		writeFileSync(`${looksEnded}.live`, "run-ended-abc123\n");
		const other = join(tmpRoot, "tool-dir");
		mkdirSync(other);
		for (const p of [
			join(looksEnded, "big.bin"),
			looksEnded,
			`${looksEnded}.live`,
			other,
		])
			utimesSync(p, fourHoursAgo, fourHoursAgo);
		return { tmpRoot, looksEnded, other };
	};
	/** 95% used at the first read, 50% after the repair. */
	const fullThenHalf = (tmpRoot: string): CollectHostFaultsOpts["statfs"] => {
		let calls = 0;
		return (path) => {
			expect(path).toBe(tmpRoot);
			calls++;
			return calls === 1
				? { freeBytes: 5, totalBytes: 100 }
				: { freeBytes: 50, totalBytes: 100 };
		};
	};

	// Send-back 2, blocker 1: the repair deleted a live Unix listener's socket.
	test("a live listener's socket inside an ended-looking run scratch survives the repair", async () => {
		const { tmpRoot, looksEnded, other } = setup();
		const sock = join(looksEnded, "dev.sock");
		const server = createServer((c) => c.end("ok"));
		const listening = Promise.withResolvers<void>();
		server.listen(sock, listening.resolve);
		await listening.promise;
		try {
			const recorded = [{ name: "/srv/turn-homes/p/tmp/run-x-1", bytes: 7 }];
			const report = await collectHostFaults(
				baseOpts({
					tmpRoot,
					statfs: fullThenHalf(tmpRoot),
					removeEndedScratch: () => recorded,
					now,
				}),
			);
			// The repair reports what the daemon's record removed, and nothing else goes.
			expect(report.tmp?.swept).toEqual(recorded);
			expect(report.tmp?.usedRatioBefore).toBeCloseTo(0.95);
			expect(report.tmp?.usedRatio).toBeCloseTo(0.5);
			for (const p of [looksEnded, `${looksEnded}.live`, other])
				expect(existsSync(p)).toBe(true);
			const reply = Promise.withResolvers<string>();
			const c = connect(sock);
			let text = "";
			c.on("data", (d) => {
				text += d.toString();
			});
			c.on("end", () => reply.resolve(text));
			c.on("error", reply.reject);
			expect(await reply.promise).toBe("ok");
		} finally {
			const closed = Promise.withResolvers<void>();
			server.close(() => closed.resolve());
			await closed.promise;
		}
	});

	test("at 50% used the repair does not run", async () => {
		const { tmpRoot, looksEnded } = setup();
		const report = await collectHostFaults(
			baseOpts({
				tmpRoot,
				removeEndedScratch: () => {
					throw new Error("the repair ran below the limit");
				},
				now,
			}),
		);
		expect(report.tmp).toEqual({
			freeBytes: 50,
			totalBytes: 100,
			usedRatio: 0.5,
			usedRatioBefore: 0.5,
			swept: [],
		});
		expect(existsSync(looksEnded)).toBe(true);
	});

	test("a failed statfs reports tmp null", async () => {
		const report = await collectHostFaults(baseOpts({ statfs: () => null }));
		expect(report.tmp).toBeNull();
	});
});

/** Our own spawn helper: a tagged `sleep 30` that the test kills itself. */
function spawnTagged(tag: string): ChildProcess {
	return spawn("sleep", ["30"], {
		env: { ...process.env, OTTR_RUN_TAG: tag },
		stdio: "ignore",
	});
}

/** Polls: the kernel gives no event for a child's exec, so a short loop waits. */
async function waitFor(cond: () => boolean, ms: number): Promise<boolean> {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (cond()) return true;
		await Bun.sleep(20);
	}
	return cond();
}

const execed = (pid: number): boolean => {
	try {
		return readFileSync(`/proc/${pid}/cmdline`, "utf8").startsWith("sleep");
	} catch {
		return false;
	}
};

describe("cgroups and tagged processes of ended runs", () => {
	// OTTR-1395: the run cgroup is the only ownership proof, so a tagged process
	// without a cgroup is never a target, even with an ended run's tag.
	test("a tagged process with no leftover cgroup is not killed and not reported", async () => {
		const tagged = spawnTagged("ended-1");
		try {
			const taggedPid = tagged.pid as number;
			expect(await waitFor(() => execed(taggedPid), 2000)).toBe(true);
			// A fixture /proc holding only our child: the check never sees another
			// tagged process of this host.
			const procRoot = tempDir("hf-proc-");
			mkdirSync(join(procRoot, String(taggedPid)));
			for (const f of ["environ", "cmdline"])
				writeFileSync(
					join(procRoot, String(taggedPid), f),
					readFileSync(`/proc/${taggedPid}/${f}`),
				);
			const report = await collectHostFaults(baseOpts({ procRoot }));
			expect(report.leftovers).toEqual([]);
			expect(tagged.exitCode).toBeNull();
			expect(tagged.signalCode).toBeNull();
		} finally {
			tagged.kill("SIGKILL");
		}
	});

	test("kills only the leftover cgroups; an empty one reports nothing", async () => {
		const runs = tempDir("hf-cg-");
		const procRoot = tempDir("hf-proc-");
		for (const name of ["run-live", "run-dead", "run-empty"])
			mkdirSync(join(runs, name));
		writeFileSync(join(runs, "cgroup.procs"), "");
		writeFileSync(join(runs, "run-dead", "cgroup.procs"), "4321\n");
		mkdirSync(join(procRoot, "4321"));
		writeFileSync(join(procRoot, "4321", "cmdline"), "node\0stray.js\0");
		const calls: string[] = [];
		const report = await collectHostFaults(
			baseOpts({
				procRoot,
				runsCgroupDir: runs,
				liveCgroups: new Set([join(runs, "run-live")]),
				killCgroup: async (dir) => {
					calls.push(dir);
					return dir.endsWith("run-dead") ? [4321] : [];
				},
			}),
		);
		expect(calls.sort()).toEqual([
			join(runs, "run-dead"),
			join(runs, "run-empty"),
		]);
		expect(report.leftovers).toEqual([
			{
				pid: 4321,
				command: "node stray.js",
				cgroup: join(runs, "run-dead"),
				killed: true,
			},
		]);
	});
});

describe("hung sync", () => {
	const BTIME = 1_700_000_000;
	const UPTIME_S = 100_000;
	const now = (BTIME + UPTIME_S) * 1000;
	const startTicks = (agoS: number): number => (UPTIME_S - agoS) * 100;
	const statLine = (pid: number, comm: string, state: string, ticks: number) =>
		`${pid} (${comm}) ${state} ${Array(18).fill("0").join(" ")} ${ticks} 0 0\n`;

	const fixture = (): string => {
		const procRoot = tempDir("hf-proc-");
		writeFileSync(join(procRoot, "stat"), `cpu  1 2 3 4\nbtime ${BTIME}\n`);
		const procs: [number, string, string, number][] = [
			[500, "sync", "D", 660],
			[501, "sync", "S", 660],
			[502, "sync", "D", 300],
			[503, "rsync", "D", 660],
		];
		for (const [pid, comm, state, ago] of procs) {
			mkdirSync(join(procRoot, String(pid)));
			writeFileSync(
				join(procRoot, String(pid), "stat"),
				statLine(pid, comm, state, startTicks(ago)),
			);
			writeFileSync(join(procRoot, String(pid), "cmdline"), `${comm}\0`);
		}
		mkdirSync(join(procRoot, "self"));
		writeFileSync(
			join(procRoot, "self", "mountinfo"),
			"22 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw\n" +
				"36 22 0:32 / /mnt/remote\\040share rw,nosuid,relatime shared:5 - fuse.sshfs user@host:/srv rw,user_id=0\n",
		);
		return procRoot;
	};

	test("reports only a D-state sync older than 10 minutes, naming the fuse mount", () => {
		expect(STUCK_SYNC_MS).toBe(600_000);
		expect(stuckSyncProcesses({ procRoot: fixture(), now })).toEqual([
			{ pid: 500, ageS: 660, command: "sync", mounts: ["/mnt/remote share"] },
		]);
	});

	test("collectHostFaults reports it and kills nothing", async () => {
		const report = await collectHostFaults(
			baseOpts({
				procRoot: fixture(),
				now,
			}),
		);
		expect(report.stuckSync.map((s) => s.pid)).toEqual([500]);
		expect(report.stuckSync[0]?.mounts).toEqual(["/mnt/remote share"]);
		expect(report.leftovers).toEqual([]);
	});
});

describe("/dev/null", () => {
	test("passes the guard's result through", async () => {
		const report = await collectHostFaults(
			baseOpts({
				devNull: {
					check: () => ({
						broken: true,
						repaired: true,
						keptAs: "/dev/null.broken-x",
						notice: "/dev/null was a regular file",
						first: true,
					}),
				},
			}),
		);
		expect(report.devNull).toEqual({
			broken: true,
			repaired: true,
			notice: "/dev/null was a regular file",
		});
	});

	test("a regular file at the guard's path is kept aside and recreated", async () => {
		const dir = tempDir("hf-devnull-");
		const path = join(dir, "null");
		writeFileSync(path, "fatal: not a git repository\n");
		let made = false;
		const charDevice = {
			isCharacterDevice: () => true,
			rdev: DEV_NULL_RDEV,
		} as unknown as Stats;
		// mknod needs root: the injected exec stands in for it, and stat sees the
		// device it would have made. Rename, chmod and the head read are real.
		const guard = createDevNullGuard({
			path,
			stat: (p) => {
				if (p === path && made) return charDevice;
				try {
					return lstatSync(p);
				} catch {
					return null;
				}
			},
			exec: () => {
				made = true;
				writeFileSync(path, "");
				return { ok: true, detail: null };
			},
			now: () => Date.parse("2026-11-29T10:00:00Z"),
		});
		const report = await collectHostFaults(baseOpts({ devNull: guard }));
		expect(report.devNull.broken).toBe(true);
		expect(report.devNull.repaired).toBe(true);
		expect(report.devNull.notice).toContain("fatal: not a git repository");
		const keptAs = `${path}.broken-2026-11-29T10:00:00Z`;
		expect(readFileSync(keptAs, "utf8")).toBe("fatal: not a git repository\n");
	});
});

const VALID: HostFaultReport = {
	host: "w1",
	runLimits: { enabled: false, reason: "cgroup root not writable" },
	tmp: {
		freeBytes: 1,
		totalBytes: 2,
		usedRatio: 0.5,
		usedRatioBefore: 0.95,
		swept: [{ name: "turn-x", bytes: 3 }],
	},
	leftovers: [
		{
			pid: 9,
			command: "sleep 30",
			cgroup: "/sys/fs/cgroup/ottr-runs/t",
			killed: true,
		},
	],
	stuckSync: [{ pid: 7, ageS: 660, command: "sync", mounts: ["/mnt/x"] }],
	devNull: { broken: false, repaired: false, notice: null },
	layers: [],
};

describe("isHostFaultReport", () => {
	test("accepts a valid report and rejects bad shapes", () => {
		expect(isHostFaultReport(VALID)).toBe(true);
		expect(isHostFaultReport({ ...VALID, tmp: null })).toBe(true);
		expect(isHostFaultReport(null)).toBe(false);
		expect(isHostFaultReport([])).toBe(false);
		const { host: _host, ...noHost } = VALID;
		expect(isHostFaultReport(noHost)).toBe(false);
		expect(isHostFaultReport({ ...VALID, leftovers: "x" })).toBe(false);
		expect(isHostFaultReport({ ...VALID, leftovers: [{ pid: "9" }] })).toBe(
			false,
		);
		expect(
			isHostFaultReport({
				...VALID,
				stuckSync: [{ ...VALID.stuckSync[0], mounts: [1] }],
			}),
		).toBe(false);
		const layer = {
			home: "/h",
			layer: null,
			faults: [],
			capped: false,
			recordError: null,
		};
		expect(isHostFaultReport({ ...VALID, layers: [layer] })).toBe(true);
		// The AGEN-146 in-place overwrite fault rides the worker report too.
		expect(
			isHostFaultReport({
				...VALID,
				layers: [
					{
						...layer,
						faults: [{ path: "/p", uid: 0, mode: 0o644, issue: "content" }],
					},
				],
			}),
		).toBe(true);
		expect(
			isHostFaultReport({ ...VALID, layers: [{ ...layer, home: 3 }] }),
		).toBe(false);
		expect(
			isHostFaultReport({
				...VALID,
				layers: [
					{
						...layer,
						faults: [{ path: "/p", uid: 0, mode: 0o644, issue: "weird" }],
					},
				],
			}),
		).toBe(false);
		expect(
			isHostFaultReport({ ...VALID, layers: [{ ...layer, capped: "no" }] }),
		).toBe(false);
	});
});

describe("fetchHostFaults", () => {
	let reply: () => Response = () => Response.json(VALID);
	const seen: { method: string; path: string; token: string | null }[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: (req) => {
			seen.push({
				method: req.method,
				path: new URL(req.url).pathname,
				token: req.headers.get("x-otwr-token"),
			});
			return reply();
		},
	});
	const url = `http://127.0.0.1:${server.port}`;
	afterAll(() => server.stop(true));

	test("POSTs /hostfaults with the token and parses a valid report", async () => {
		expect(await fetchHostFaults(url, "tok")).toEqual(VALID);
		expect(seen.at(-1)).toEqual({
			method: "POST",
			path: "/hostfaults",
			token: "tok",
		});
	});

	test("a malformed body throws", async () => {
		reply = () => Response.json({ ...VALID, leftovers: "x" });
		await expect(fetchHostFaults(url, "tok")).rejects.toThrow(
			"malformed report",
		);
	});

	test("a 500 throws with the status", async () => {
		reply = () => new Response("boom", { status: 500 });
		await expect(fetchHostFaults(url, undefined)).rejects.toThrow(
			"responded 500: boom",
		);
		expect(seen.at(-1)?.token).toBeNull();
	});
});

// OTTR-1466: the supervisor's live-layer integrity check
// (docs/specs/turn-layer-integrity.md, section "Supervisor checks the live layers").
describe("live layer integrity", () => {
	const uid = process.geteuid?.() ?? 0;
	// The owner fault needs a real second uid to chown to, so only a root runner
	// has it (the canaryTurn pattern); the rest of the checks run unprivileged.
	const rootTest = uid === 0 ? test : test.skip;
	/** A fixture live layer: `<home>/.alate/layers/<id>` with `.agents` content
	 * and a valid installed record; `<home>/.alate/current` points at it. The
	 * record keys are the file paths with the first component's dot stripped. */
	const layerFixture = (
		files: Record<string, string>,
	): {
		home: string;
		layer: string;
	} => {
		const home = tempDir("hf-home-");
		const layer = join(home, ".alate", "layers", "e0cc40d6c430-1");
		const record: Record<string, string> = {};
		for (const [rel, body] of Object.entries(files)) {
			mkdirSync(dirname(join(layer, rel)), { recursive: true, mode: 0o755 });
			writeFileSync(join(layer, rel), body, { mode: 0o644 });
			record[rel.replace(/^\./, "")] = "0".repeat(64);
		}
		mkdirSync(join(layer, ".alate"), { recursive: true, mode: 0o755 });
		writeFileSync(
			join(layer, ".alate", "installed.json"),
			JSON.stringify(record),
			{ mode: 0o644 },
		);
		symlinkSync(layer, join(home, ".alate", "current"));
		return { home, layer };
	};

	test("a home with no live layer reports no findings", () => {
		const home = tempDir("hf-home-");
		expect(checkLayerIntegrity(home, uid)).toEqual({
			home,
			layer: null,
			faults: [],
			capped: false,
			recordError: null,
		});
	});

	test("a daemon-owned layer whose record covers .agents catches nothing", () => {
		const { home, layer } = layerFixture({
			".agents/skills/x/SKILL.md": "---\nname: x\n",
			".agents/skills/x/body.md": "hello",
		});
		expect(checkLayerIntegrity(home, uid)).toEqual({
			home,
			layer,
			faults: [],
			capped: false,
			recordError: null,
		});
	});

	test("a group-writable entry is a writable fault", () => {
		const { home, layer } = layerFixture({ ".agents/skills/x/SKILL.md": "x" });
		const file = join(layer, ".agents", "skills", "x", "SKILL.md");
		chmodSync(file, 0o664);
		const out = checkLayerIntegrity(home, uid);
		expect(out.faults.map((f) => [f.issue, f.path, f.uid])).toEqual([
			["writable", file, uid],
		]);
		expect(out.faults[0]!.mode & 0o777).toBe(0o664);
		expect(out.capped).toBe(false);
		expect(out.recordError).toBeNull();
	});

	// OTTR-1632: Linux reports mode 0777 for every symbolic link, so the old
	// mode test turned 60 daemon-owned links into writable faults and tripped
	// the cap, which then switched the extras and content checks off.
	test("symbolic links never report a writable fault and do not trip the cap", () => {
		const { home, layer } = layerFixture({
			".agents/skills/x/SKILL.md": "x",
		});
		const file = join(layer, ".agents", "skills", "x", "SKILL.md");
		chmodSync(file, 0o666);
		const dir = join(layer, ".omp", "links");
		mkdirSync(dir, { recursive: true, mode: 0o755 });
		for (let i = 0; i < 60; i++)
			symlinkSync("./nowhere", join(dir, `l${i}`));
		const out = checkLayerIntegrity(home, uid);
		expect(out.faults.map((f) => [f.issue, f.path, f.uid])).toEqual([
			["writable", file, uid],
		]);
		expect(out.capped).toBe(false);
	});

	test("files under .agents absent from the record are extra faults", () => {
		const { home, layer } = layerFixture({ ".agents/skills/x/SKILL.md": "x" });
		const planted = join(layer, ".agents", "skills", "planted.md");
		writeFileSync(planted, "x", { mode: 0o644 });
		const out = checkLayerIntegrity(home, uid);
		expect(out.faults.map((f) => [f.issue, f.path])).toEqual([
			["extra", planted],
		]);
	});

	// AGEN-146 (OTTR-1466): a recorded entry rewritten in place after the install
	// keeps its daemon owner and read-only mode, so only its mtime betrays it.
	test("a recorded entry modified after the install is a content fault", () => {
		const { home, layer } = layerFixture({
			".agents/skills/x/SKILL.md": "---\nname: x\n",
			".agents/skills/y/SKILL.md": "---\nname: y\n",
		});
		const overwritten = join(layer, ".agents", "skills", "x", "SKILL.md");
		writeFileSync(overwritten, "---\nname: x\nhijacked: true\n", {
			mode: 0o644,
		});
		const recordMtime = statSync(
			join(layer, ".alate", "installed.json"),
		).mtimeMs;
		utimesSync(overwritten, new Date(), new Date(recordMtime + 5000));
		const out = checkLayerIntegrity(home, uid);
		expect(out.faults.map((f) => [f.issue, f.path])).toEqual([
			["content", overwritten],
		]);
		expect(out.capped).toBe(false);
	});

	test("an install-time file whose record hash never matched is no fault", () => {
		// The fixture records placeholder hashes: on the reference stack a
		// deterministic third of alate's recorded entries never matches the plain
		// file bytes (alate hashes the install source), so the content rule
		// silences every entry whose mtime still sits at the install.
		const { home, layer } = layerFixture({
			".agents/skills/x/SKILL.md": "---\nname: x\n",
			".omp/plugins/p/index.js": "export {};\n",
		});
		const recordMtime = statSync(
			join(layer, ".alate", "installed.json"),
		).mtimeMs;
		// Same-second writes can tie the record's mtime; age the file explicitly.
		utimesSync(
			join(layer, ".omp", "plugins", "p", "index.js"),
			new Date(),
			new Date(recordMtime - 5000),
		);
		const out = checkLayerIntegrity(home, uid);
		expect(out.faults).toEqual([]);
		expect(out.recordError).toBeNull();
	});

	test("a fresh post-install file outside .agents is no fault", () => {
		const { home, layer } = layerFixture({ ".agents/skills/x/SKILL.md": "x" });
		const churned = join(
			layer,
			".omp",
			"plugins",
			"node_modules",
			"pkg",
			"i.js",
		);
		mkdirSync(dirname(churned), { recursive: true, mode: 0o755 });
		writeFileSync(churned, "x", { mode: 0o644 });
		const recordMtime = statSync(
			join(layer, ".alate", "installed.json"),
		).mtimeMs;
		utimesSync(churned, new Date(), new Date(recordMtime + 5000));
		const out = checkLayerIntegrity(home, uid);
		expect(out.faults).toEqual([]);
	});

	test("a record that exists but is not an object is a recordError and skips the extras check", () => {
		const { home, layer } = layerFixture({ ".agents/skills/x/SKILL.md": "x" });
		writeFileSync(join(layer, ".agents", "skills", "planted.md"), "x", {
			mode: 0o644,
		});
		writeFileSync(join(layer, ".alate", "installed.json"), "[]", {
			mode: 0o644,
		});
		const out = checkLayerIntegrity(home, uid);
		expect(out.faults).toEqual([]);
		expect(out.recordError).not.toBeNull();
	});

	test("the fault cap stops the walk and reports the cap", () => {
		const { home, layer } = layerFixture({ ".agents/keep.md": "x" });
		for (let i = 0; i < 60; i++)
			writeFileSync(join(layer, ".agents", `planted-${i}.md`), "x", {
				mode: 0o644,
			});
		const out = checkLayerIntegrity(home, uid);
		expect(out.faults).toHaveLength(50);
		expect(out.capped).toBe(true);
	});

	test("an entry outside daemonUid is an owner fault", () => {
		const { home, layer } = layerFixture({ ".agents/skills/x/SKILL.md": "x" });
		const file = join(layer, ".agents", "skills", "x", "SKILL.md");
		// A foreign daemonUid makes every entry an owner fault, the SKILL.md among them.
		const out = checkLayerIntegrity(home, uid + 1);
		expect(out.faults.map((f) => [f.issue, f.path, f.uid])).toContainEqual([
			"owner",
			file,
			uid,
		]);
		expect(out.faults.every((f) => f.issue === "owner")).toBe(true);
	});

	rootTest(
		"an entry owned by another uid is an owner fault [requires uid 0]",
		() => {
			const { home, layer } = layerFixture({
				".agents/skills/x/SKILL.md": "x",
			});
			const file = join(layer, ".agents", "skills", "x", "SKILL.md");
			chownSync(file, 1, process.getgid?.() ?? 0);
			const out = checkLayerIntegrity(home, uid);
			expect(out.faults.map((f) => [f.issue, f.path, f.uid])).toEqual([
				["owner", file, 1],
			]);
		},
	);

	test("collectHostFaults carries the layer check of the worker's home", async () => {
		const { home, layer } = layerFixture({ ".agents/skills/x/SKILL.md": "x" });
		const report = await collectHostFaults(baseOpts({ layerHomes: [home] }));
		expect(report.layers).toEqual([
			{ home, layer, faults: [], capped: false, recordError: null },
		]);
	});
});

// OTTR-1476: the shared store modes, recorded each tick; a change is a drift.
describe("store mode watch", () => {
	const fixture = () => {
		const dir = join(tempDir("hf-store-"), "agent");
		mkdirSync(dir);
		const db = join(dir, "agent.db");
		writeFileSync(db, "");
		chmodSync(dir, 0o1777);
		chmodSync(db, 0o666);
		const watch = createStoreModeWatch([
			{ path: dir, want: 0o1777 },
			{ path: db, want: 0o666 },
		]);
		return { dir, db, watch };
	};

	test("the first record and unchanged modes are no drift", () => {
		const { watch } = fixture();
		expect(watch.check(1_000)).toEqual([]);
		expect(watch.check(61_000)).toEqual([]);
	});

	test("a mode change is a drift with the old and new mode and its window", () => {
		const { dir, db, watch } = fixture();
		watch.check(1_000);
		chmodSync(dir, 0o700);
		chmodSync(db, 0o600);
		expect(watch.check(61_000)).toEqual([
			{
				path: dir,
				from: 0o1777,
				to: 0o700,
				want: 0o1777,
				since: 1_000,
				at: 61_000,
			},
			{
				path: db,
				from: 0o666,
				to: 0o600,
				want: 0o666,
				since: 1_000,
				at: 61_000,
			},
		]);
		// The repair back is its own drift; the first one stays recorded.
		chmodSync(dir, 0o1777);
		const later = watch.check(121_000);
		expect(later.map((d) => [d.path, d.from, d.to, d.at])).toEqual([
			[dir, 0o1777, 0o700, 61_000],
			[db, 0o666, 0o600, 61_000],
			[dir, 0o700, 0o1777, 121_000],
		]);
	});

	test("a removed entry is a drift to null, and drifts expire after the keep time", () => {
		const { db, watch } = fixture();
		watch.check(1_000);
		rmSync(db);
		expect(watch.check(2_000)).toEqual([
			{ path: db, from: 0o666, to: null, want: 0o666, since: 1_000, at: 2_000 },
		]);
		expect(watch.check(2_000 + STORE_DRIFT_KEEP_MS - 1)).toHaveLength(1);
		expect(watch.check(2_000 + STORE_DRIFT_KEEP_MS)).toEqual([]);
	});
});

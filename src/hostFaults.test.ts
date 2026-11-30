import { afterAll, describe, expect, test } from "bun:test";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	type Stats,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDevNullGuard, DEV_NULL_RDEV } from "./devNullGuard.ts";
import {
	type CollectHostFaultsOpts,
	collectHostFaults,
	fetchHostFaults,
	type HostFaultReport,
	isHostFaultReport,
	STUCK_SYNC_MS,
	stuckSyncProcesses,
} from "./hostFaults.ts";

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

/** Opts that touch nothing of the host: empty fixture /proc, no cgroups, fake
 * /dev/null guard, a statfs at 50% used. */
function baseOpts(
	over: Partial<CollectHostFaultsOpts> = {},
): CollectHostFaultsOpts {
	return {
		procRoot: tempDir("hf-proc-"),
		tmpRoot: tempDir("hf-tmp-"),
		statfs: () => ({ freeBytes: 50, totalBytes: 100 }),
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
	// The worker deletes nothing in /tmp: a full /tmp only reports.
	test("a full /tmp is a notice only: nothing is deleted and a live listener still answers", async () => {
		const { tmpRoot, looksEnded, other } = setup();
		const sock = join(looksEnded, "dev.sock");
		const server = createServer((c) => c.end("ok"));
		const listening = Promise.withResolvers<void>();
		server.listen(sock, listening.resolve);
		await listening.promise;
		try {
			const report = await collectHostFaults(
				baseOpts({
					tmpRoot,
					statfs: (path) => {
						expect(path).toBe(tmpRoot);
						return { freeBytes: 5, totalBytes: 100 };
					},
					now,
				}),
			);
			expect(report.tmp?.freeBytes).toBe(5);
			expect(report.tmp?.totalBytes).toBe(100);
			expect(report.tmp?.usedRatio).toBeCloseTo(0.95);
			expect(Object.keys(report.tmp ?? {}).sort()).toEqual([
				"freeBytes",
				"totalBytes",
				"usedRatio",
			]);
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

	test("at 50% used the report says so", async () => {
		const { tmpRoot, looksEnded } = setup();
		const report = await collectHostFaults(baseOpts({ tmpRoot, now }));
		expect(report.tmp).toEqual({
			freeBytes: 50,
			totalBytes: 100,
			usedRatio: 0.5,
		});
		expect(existsSync(looksEnded)).toBe(true);
	});

	test("a failed statfs reports tmp null", async () => {
		const report = await collectHostFaults(baseOpts({ statfs: () => null }));
		expect(report.tmp).toBeNull();
	});
});

describe("processes of ended runs", () => {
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
		const killed: string[] = [];
		const report = await collectHostFaults(
			baseOpts({
				procRoot: fixture(),
				now,
				killCgroup: async (dir) => {
					killed.push(dir);
					return [];
				},
			}),
		);
		expect(report.stuckSync.map((s) => s.pid)).toEqual([500]);
		expect(report.stuckSync[0]?.mounts).toEqual(["/mnt/remote share"]);
		expect(killed).toEqual([]);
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
	tmp: { freeBytes: 1, totalBytes: 2, usedRatio: 0.5 },
	leftovers: [
		{
			pid: 9,
			command: "sleep 30",
			cgroup: "/sys/fs/cgroup/ottr-runs/run-x",
			killed: true,
		},
	],
	stuckSync: [{ pid: 7, ageS: 660, command: "sync", mounts: ["/mnt/x"] }],
	devNull: { broken: false, repaired: false, notice: null },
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
				leftovers: [{ ...VALID.leftovers[0], cgroup: null }],
			}),
		).toBe(false);
		expect(
			isHostFaultReport({
				...VALID,
				stuckSync: [{ ...VALID.stuckSync[0], mounts: [1] }],
			}),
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

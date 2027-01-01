import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import type { StatsFs } from "node:fs";
import {
	chmodSync,
	chownSync,
	existsSync,
	lstatSync,
	lutimesSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { uidFixtureDir } from "./test/uidFixture.ts";
import {
	formatBytes,
	runMarkerPath,
	SWEEP_CLOCK_SKEW_MS,
	sweepSystemTmp,
	sweepTmpDirs,
	sweepTmpDirsLogged,
	sweepValidateTargetTars,
	tmpDiskSpace,
	touchRunMarker,
	touchRunMarkers,
} from "./tmpsweep.ts";

const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
const rootTest = isRoot ? test : test.skip;

describe("sweepTmpDirs", () => {
	const root = mkdtempSync(join(tmpdir(), "sweeptest-"));
	const procRoot = mkdtempSync(join(tmpdir(), "sweepproc-"));
	const old = Date.now() / 1000 - 25 * 60 * 60;
	const oldMs = old * 1000;

	/** One old top-level entry under the fixture root, fresh entries left alone. */
	const make = (name: string, inner?: string, innerAge?: number): string => {
		const p = join(root, name);
		mkdirSync(p, { recursive: true });
		if (inner !== undefined) writeFileSync(join(p, inner), "x");
		utimesSync(p, old, old);
		if (inner !== undefined && innerAge !== undefined) {
			const t = (Date.now() - innerAge) / 1000;
			utimesSync(join(p, inner), t, t);
		}
		return p;
	};

	test("removes old entries, prefixed or not; keeps fresh entries", () => {
		mkdirSync(join(root, "turn-old"));
		writeFileSync(join(root, "turn-oldfile"), "x");
		mkdirSync(join(root, "turn-new"));
		for (const name of ["turn-old", "turn-oldfile"]) {
			utimesSync(join(root, name), old, old);
		}
		// OTTR-754: unprefixed entries are just entries — the uniform rule removes them too.
		const removed = sweepTmpDirs(root, { procRoot });
		const names = removed.map((e) => e.name);
		expect(names).toContain("turn-old");
		expect(names).toContain("turn-oldfile");
		expect(existsSync(join(root, "turn-old"))).toBe(false);
		expect(existsSync(join(root, "turn-oldfile"))).toBe(false);
		expect(existsSync(join(root, "turn-new"))).toBe(true);
	});

	test("removes old unprefixed dir and file, keeps fresh entry", () => {
		const dir = make("plain-dir");
		const file = join(root, "plain-file");
		writeFileSync(file, "y");
		utimesSync(file, old, old);
		mkdirSync(join(root, "fresh-dir")); // Genuinely fresh: make() would age it.
		const removed = sweepTmpDirs(root, { procRoot }).map((e) => e.name);
		expect(removed).toContain("plain-dir");
		expect(removed).toContain("plain-file");
		expect(existsSync(dir)).toBe(false);
		expect(existsSync(file)).toBe(false);
		expect(existsSync(join(root, "fresh-dir"))).toBe(true);
	});

	test("a 7 h entry without a guard goes, a 5 h entry stays (OTTR-1710)", () => {
		const gone = join(root, "aged-7h");
		mkdirSync(gone);
		writeFileSync(join(gone, "leftover"), "x");
		const t7 = (Date.now() - 7 * 60 * 60 * 1000) / 1000;
		utimesSync(gone, t7, t7);
		utimesSync(join(gone, "leftover"), t7, t7);
		const kept = join(root, "aged-5h");
		mkdirSync(kept);
		writeFileSync(join(kept, "leftover"), "x");
		const t5 = (Date.now() - 5 * 60 * 60 * 1000) / 1000;
		utimesSync(kept, t5, t5);
		utimesSync(join(kept, "leftover"), t5, t5);
		const removed = sweepTmpDirs(root, { procRoot }).map((e) => e.name);
		expect(removed).toContain("aged-7h");
		expect(existsSync(gone)).toBe(false);
		expect(removed).not.toContain("aged-5h");
		expect(existsSync(kept)).toBe(true);
	});

	test("a 7 h run scratch with a 2 h marker stays: the tick refreshes markers hourly", () => {
		// The second AGE_MS use: the marker freshness window. Each pass
		// refreshes a live run's marker first (src/worker.ts), so a live
		// marker never reads older than about one hour — inside the 6 h
		// window — and the 7 h quiet scratch under the 2 h marker stays.
		const scratch = join(root, "run-aged7h-marker2h");
		mkdirSync(scratch);
		writeFileSync(join(scratch, "used"), "x");
		const t7 = (Date.now() - 7 * 60 * 60 * 1000) / 1000;
		utimesSync(scratch, t7, t7);
		utimesSync(join(scratch, "used"), t7, t7);
		const marker = runMarkerPath(scratch);
		writeFileSync(marker, `${basename(scratch)}\n`);
		const t2 = (Date.now() - 2 * 60 * 60 * 1000) / 1000;
		utimesSync(marker, t2, t2);
		const removed = sweepTmpDirs(root, { procRoot }).map((e) => e.name);
		expect(removed).not.toContain("run-aged7h-marker2h");
		expect(removed).not.toContain("run-aged7h-marker2h.live");
		expect(existsSync(scratch)).toBe(true);
		expect(existsSync(marker)).toBe(true);
	});

	test("newest-mtime rule: inner mtime decides, not the entry's own", () => {
		// Old dir holding a fresh inner file: kept.
		make("old-outer-fresh-inner", "fresh.txt", 0);
		// Fresh dir holding an old inner file: kept (fresh outer still wins).
		const freshOuter = join(root, "fresh-outer");
		mkdirSync(freshOuter);
		writeFileSync(join(freshOuter, "old.txt"), "x");
		utimesSync(join(freshOuter, "old.txt"), old, old);
		const removed = sweepTmpDirs(root, { procRoot }).map((e) => e.name);
		expect(removed).not.toContain("old-outer-fresh-inner");
		expect(removed).not.toContain("fresh-outer");
		expect(existsSync(join(root, "old-outer-fresh-inner"))).toBe(true);
		expect(existsSync(freshOuter)).toBe(true);
	});

	test("skips an entry a live process holds via /proc fd or cwd", () => {
		const held = make("held-by-proc");
		const pid = join(procRoot, "4242");
		mkdirSync(join(pid, "fd"), { recursive: true });
		symlinkSync(`${held}/scratch.txt`, join(pid, "fd", "3"));
		symlinkSync(held, join(pid, "cwd"));
		// A deleted suffix on the link target matches too (matchSweepTarget's marker).
		const heldDeleted = make("held-deleted");
		mkdirSync(join(procRoot, "4243", "fd"), { recursive: true });
		symlinkSync(`${heldDeleted} (deleted)`, join(procRoot, "4243", "fd", "3"));
		const removed = sweepTmpDirs(root, { procRoot }).map((e) => e.name);
		expect(removed).not.toContain("held-by-proc");
		expect(removed).not.toContain("held-deleted");
		expect(existsSync(held)).toBe(true);
		expect(existsSync(heldDeleted)).toBe(true);
	});

	test("skips an aged entry a live process names in argv or exe", () => {
		const heldArgv = make("held-by-argv");
		const pid = join(procRoot, "4244");
		mkdirSync(pid, { recursive: true });
		// NUL-separated argv like the kernel writes it; one absolute path into the
		// entry holds it, the flag arg never matches anything.
		writeFileSync(
			join(pid, "cmdline"),
			Buffer.from(`${heldArgv}/bin/tool\0--flag\0`),
		);
		const heldExe = make("held-by-exe");
		mkdirSync(join(procRoot, "4245"), { recursive: true });
		symlinkSync(`${heldExe}/bin/tool`, join(procRoot, "4245", "exe"));
		const removed = sweepTmpDirs(root, { procRoot }).map((e) => e.name);
		expect(removed).not.toContain("held-by-argv");
		expect(removed).not.toContain("held-by-exe");
		expect(existsSync(heldArgv)).toBe(true);
		expect(existsSync(heldExe)).toBe(true);
	});

	test("keeps an aged entry a real child process holds as cwd; the sweep never signals", async () => {
		// The acceptance drill: the hold comes from a live child this test created and
		// the sweep reads the real /proc. sweepTmpDirs never signals — it only reads
		// links and cmdlines; the test itself reaps the child it spawned.
		const held = make("held-by-child-cwd");
		const child = Bun.spawn(["sleep", "30"], { cwd: held });
		try {
			const removed = sweepTmpDirs(root).map((e) => e.name);
			expect(removed).not.toContain("held-by-child-cwd");
			expect(existsSync(held)).toBe(true);
		} finally {
			child.kill();
			await child.exited;
		}
	}, 15000);

	test("sweepTmpDirsLogged logs each removal with its size and returns it", () => {
		make("logged-away", "f.txt", 25 * 60 * 60 * 1000); // aged entry, 1-byte file inside
		const lines: string[] = [];
		const realLog = console.log;
		console.log = (msg: unknown) => lines.push(String(msg));
		let swept: { name: string; bytes: number }[];
		try {
			swept = sweepTmpDirsLogged(root, { procRoot });
		} finally {
			console.log = realLog;
		}
		expect(swept.map((e) => e.name)).toContain("logged-away");
		expect(lines).toContain("sweep: removed logged-away (1 B)");
	});

	test("liveTurnStarts: start <= newest mtime keeps the entry, newer starts do not", () => {
		make("turn-owned");
		expect(
			sweepTmpDirs(root, {
				procRoot,
				liveTurnStarts: [oldMs - 1000],
			}).map((e) => e.name),
		).not.toContain("turn-owned");
		expect(existsSync(join(root, "turn-owned"))).toBe(true);
		expect(
			sweepTmpDirs(root, {
				procRoot,
				liveTurnStarts: [Date.now()],
			}).map((e) => e.name),
		).toContain("turn-owned");
		expect(existsSync(join(root, "turn-owned"))).toBe(false);
	});

	test("a start within the clock skew keeps an entry born just before it", () => {
		// The kernel may stamp an inode a few ms behind Date.now(): a scratch created
		// right at its run's birth then reads older than the start. The guard's skew
		// slack keeps it; a start beyond the skew does not.
		make("born-under-start");
		const startMs = oldMs + 4; // the entry reads 4 ms older than the run's start
		expect(
			sweepTmpDirs(root, {
				procRoot,
				liveTurnStarts: [startMs],
				now: oldMs + 25 * 60 * 60 * 1000,
			}).map((e) => e.name),
		).not.toContain("born-under-start");
		expect(existsSync(join(root, "born-under-start"))).toBe(true);
		const beyondSkew = oldMs + SWEEP_CLOCK_SKEW_MS + 60_000;
		expect(
			sweepTmpDirs(root, {
				procRoot,
				liveTurnStarts: [beyondSkew],
				now: oldMs + 25 * 60 * 60 * 1000,
			}).map((e) => e.name),
		).toContain("born-under-start");
		expect(existsSync(join(root, "born-under-start"))).toBe(false);
	});

	test("removes an old prefixed entry (regression)", () => {
		make("ottr-legacy");
		expect(sweepTmpDirs(root, { procRoot }).map((e) => e.name)).toContain(
			"ottr-legacy",
		);
		expect(existsSync(join(root, "ottr-legacy"))).toBe(false);
	});

	test("bytes equal the sum of removed file sizes", () => {
		const dir = join(root, "sized");
		mkdirSync(join(dir, "nested"), { recursive: true });
		writeFileSync(join(dir, "a.bin"), "12345");
		writeFileSync(join(dir, "nested", "b.bin"), "123");
		const file = join(root, "sized-file");
		writeFileSync(file, "12");
		// The whole tree is 25 h old: the newest-inner rule sweeps it only then.
		for (const p of [
			dir,
			join(dir, "nested"),
			join(dir, "a.bin"),
			join(dir, "nested", "b.bin"),
			file,
		]) {
			utimesSync(p, old, old);
		}
		const byName = new Map(
			sweepTmpDirs(root, { procRoot }).map((e) => [e.name, e.bytes]),
		);
		expect(byName.get("sized")).toBe(8);
		expect(byName.get("sized-file")).toBe(2);
	});

	test("formatBytes uses human units", () => {
		expect(formatBytes(0)).toBe("0 B");
		expect(formatBytes(999)).toBe("999 B");
		expect(formatBytes(1024)).toBe("1 KiB");
		expect(formatBytes(1536)).toBe("1.5 KiB");
		expect(formatBytes(1024 * 1024)).toBe("1 MiB");
		expect(formatBytes(3 * 1024 * 1024 * 1024)).toBe("3 GiB");
		expect(formatBytes(5 * 1024 * 1024 * 1024 * 1024)).toBe("5 TiB");
	});

	afterAll(() => {
		for (const p of [root, procRoot])
			rmSync(p, { recursive: true, force: true });
	});
});

describe("sweepSystemTmp", () => {
	const names = ["OTTR_OWN_TMP", "TMPDIR", "TMP", "TEMP"] as const;

	// 2027-01-01: a demo board on a Windows PC deleted 901 old entries of other programs.
	test.each<[string, string | undefined, number, boolean]>([
		["a board on a normal computer deletes nothing", undefined, 0, true],
		["a board that a turn starts in a worker deletes nothing", "1", 5000, true],
		["the root service of the image sweeps", "1", 0, false],
	])("%s", (_name, flag, uid, stays) => {
		const dir = mkdtempSync(join(tmpdir(), "sweepsystem-"));
		const file = join(dir, "other-program.txt");
		writeFileSync(file, "x");
		utimesSync(file, 1, 1);
		const saved = names.map((n) => process.env[n]);
		try {
			for (const n of names) process.env[n] = dir;
			if (flag === undefined) delete process.env.OTTR_OWN_TMP;
			else process.env.OTTR_OWN_TMP = flag;
			sweepSystemTmp([], uid);
			expect(existsSync(file)).toBe(stays);
		} finally {
			for (const [i, n] of names.entries()) {
				const value = saved[i];
				if (value === undefined) delete process.env[n];
				else process.env[n] = value;
			}
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("scratch liveness markers (OTTR-1295)", () => {
	const root = mkdtempSync(join(tmpdir(), "sweepmarker-"));
	const procRoot = mkdtempSync(join(tmpdir(), "sweepmarkproc-"));
	const old = Date.now() / 1000 - 25 * 60 * 60;
	const hour = 60 * 60;

	/** One aged scratch dir with an aged inner temp write; returns its path. */
	const makeScratch = (name: string, innerAgeS: number = 25 * hour): string => {
		const p = join(root, name);
		mkdirSync(p);
		writeFileSync(join(p, "used"), "x");
		utimesSync(p, old, old);
		const t = Date.now() / 1000 - innerAgeS;
		utimesSync(join(p, "used"), t, t);
		return p;
	};

	/** The scratch's liveness marker, fresh (1 min) unless aged on purpose. */
	const makeMarker = (scratch: string, ageS: number = 60): string => {
		const m = runMarkerPath(scratch);
		writeFileSync(m, `${basename(scratch)}\n`);
		const t = Date.now() / 1000 - ageS;
		utimesSync(m, t, t);
		return m;
	};

	test("a foreign worker's fresh marker keeps a quiet aged scratch; an unmarked scratch goes", () => {
		const live = makeScratch("run-foreign-live");
		const marker = makeMarker(live);
		makeScratch("run-foreign-dead");
		// Worker B's invocation over the shared volume: its own run starts are
		// disjoint (none here) and its /proc holds nothing in the fixture.
		const removed = sweepTmpDirs(root, { procRoot }).map((e) => e.name);
		expect(removed).toContain("run-foreign-dead");
		expect(removed).not.toContain("run-foreign-live");
		expect(existsSync(live)).toBe(true);
		expect(existsSync(join(root, "run-foreign-dead"))).toBe(false);
		// The fresh marker itself survives like any fresh entry.
		expect(existsSync(marker)).toBe(true);
	});

	test("the owning worker's tick refreshes the marker and keeps its own scratch", () => {
		const live = makeScratch("run-own-live");
		makeMarker(live, 2 * hour); // unrefreshed since the last tick
		touchRunMarkers([live]); // the owner's pass runs first
		const removed = sweepTmpDirs(root, { procRoot }).map((e) => e.name);
		expect(removed).not.toContain("run-own-live");
		expect(existsSync(live)).toBe(true);
	});

	test("a crashed worker's stale marker stops guarding and both go in one pass", () => {
		const crashed = makeScratch("run-crashed");
		makeMarker(crashed, 26 * hour); // the owner died before its last refresh
		const removed = sweepTmpDirs(root, { procRoot }).map((e) => e.name);
		expect(removed).toContain("run-crashed");
		expect(removed).toContain("run-crashed.live");
		expect(existsSync(crashed)).toBe(false);
		expect(existsSync(runMarkerPath(crashed))).toBe(false);
	});

	test("a stale marker goes while a not-yet-quiet scratch waits for the next tick", () => {
		const recent = makeScratch("run-recent", 60); // wrote temp a minute ago
		makeMarker(recent, 26 * hour);
		const removed = sweepTmpDirs(root, { procRoot }).map((e) => e.name);
		expect(removed).toContain("run-recent.live");
		expect(existsSync(runMarkerPath(recent))).toBe(false);
		expect(existsSync(recent)).toBe(true);
	});

	test("touchRunMarker creates a daemon-owned marker naming its scratch", () => {
		const scratch = makeScratch("run-touched");
		touchRunMarker(scratch);
		const m = runMarkerPath(scratch);
		expect(existsSync(m)).toBe(true);
		expect(readFileSync(m, "utf8")).toBe(`${basename(scratch)}\n`);
		if (typeof process.getuid === "function")
			expect(statSync(m).uid).toBe(process.getuid());
	});

	rootTest(
		"a turn uid cannot create, touch, or delete the marker [requires uid 0]",
		() => {
			// The fixture owns this parent outside the caller's private TMPDIR.
			// The daemon owns the 0711 parent and the marker, not the scratch:
			// the worker's scratch parent is 0711 (prepareTurnCache,
			// src/cachesweep.ts). uidFixtureDir opens its root 01777, which
			// would let the turn uid create a marker beside its scratch, so the
			// parent goes back to the production mode before the probe.
			const uidRoot = uidFixtureDir("sweepmarker-uid-");
			chmodSync(uidRoot, 0o711);
			try {
				const turnUid = 12345;
				const scratch = join(uidRoot, "run-uid-proof");
				mkdirSync(scratch);
				writeFileSync(join(scratch, "used"), "x");
				chownSync(scratch, turnUid, turnUid);
				touchRunMarker(scratch);
				const m = runMarkerPath(scratch);
				expect(statSync(m).uid).toBe(0);
				// Each attempt reports its result from the same child uid.
				const probe = `(async () => {
					const fs = require("node:fs");
					const out = [];
					const attempt = (name, fn) =>
						out.push(name + ":" + (() => { try { fn(); return "ok"; } catch { return "denied"; } })());
					attempt("delete-marker", () => fs.unlinkSync(${JSON.stringify(m)}));
					attempt("create-marker", () =>
						fs.writeFileSync(${JSON.stringify(join(uidRoot, "run-evil.live"))}, "x"));
					attempt("touch-marker", () => fs.utimesSync(${JSON.stringify(m)}, new Date(), new Date()));
					attempt("delete-own-temp", () => fs.unlinkSync(${JSON.stringify(join(scratch, "used"))}));
					console.log(out.join(" "));
				})()`;
				const run = spawnSync(process.execPath, ["-e", probe], {
					uid: turnUid,
					gid: turnUid,
					encoding: "utf8",
					timeout: 30_000,
				});
				expect(run.status).toBe(0);
				expect(run.stdout.trim().split(" ").sort()).toEqual([
					"create-marker:denied",
					"delete-marker:denied",
					"delete-own-temp:ok",
					"touch-marker:denied",
				]);
			} finally {
				rmSync(uidRoot, { recursive: true, force: true });
			}
		},
	);

	afterAll(() => {
		for (const p of [root, procRoot])
			rmSync(p, { recursive: true, force: true });
	});
});

// OTTR-1693: the hourly pass over the validate-jobs staging dirs. A job's
// staged project copy (target.tar) goes a day after its mtime; everything
// else in the tree — the runner's result.json, links, other names, other
// folder kinds and depths — stays.
describe("sweepValidateTargetTars", () => {
	const root = mkdtempSync(join(tmpdir(), "sweepvaljobs-"));
	const old = Date.now() / 1000 - 25 * 60 * 60;

	const stage = (
		project: string,
		job: string,
		name: string,
		bytes: string,
	): string => {
		const dir = join(root, project, "validate-jobs", job);
		mkdirSync(dir, { recursive: true });
		const p = join(dir, name);
		writeFileSync(p, bytes);
		return p;
	};

	afterAll(() => {
		rmSync(root, { recursive: true, force: true, maxRetries: 5 });
	});

	test("a day-old target.tar goes; fresh copies, results, links and other folders stay", () => {
		const goneTar = stage("proj", "oldjob", "target.tar", "TARBYTES");
		utimesSync(goneTar, old, old);
		// A copy from the last hour stays.
		stage("proj", "freshjob", "target.tar", "FRESH");
		// A result.json of the same age is never the sweep's target.
		const oldResult = stage("proj", "withresult", "result.json", '{"ok":1}');
		utimesSync(oldResult, old, old);
		// A symlink named target.tar stays, and the file it points to with it.
		const link = join(root, "proj", "validate-jobs", "linkjob", "target.tar");
		mkdirSync(join(root, "proj", "validate-jobs", "linkjob"), {
			recursive: true,
		});
		symlinkSync(oldResult, link);
		lutimesSync(link, old, old);
		// A tar in another job kind, a tar with no job folder, and a tar nested
		// deeper than the job folder all stay; a non-directory root entry and a
		// project without validate-jobs skip without an error.
		const probeDir = join(root, "proj", "omp-probe-jobs", "oldjob");
		mkdirSync(probeDir, { recursive: true });
		const probeTar = join(probeDir, "target.tar");
		writeFileSync(probeTar, "PROBE");
		utimesSync(probeTar, old, old);
		const flatTar = join(root, "proj", "validate-jobs", "target.tar");
		writeFileSync(flatTar, "FLAT");
		utimesSync(flatTar, old, old);
		const deepDir = join(root, "proj", "validate-jobs", "deepjob", "sub");
		mkdirSync(deepDir, { recursive: true });
		const deepTar = join(deepDir, "target.tar");
		writeFileSync(deepTar, "DEEP");
		utimesSync(deepTar, old, old);
		mkdirSync(join(root, "novjobs"));
		writeFileSync(join(root, "stray"), "not a project dir");

		const swept = sweepValidateTargetTars(root);

		expect(swept.map((e) => e.path)).toEqual([goneTar]);
		expect(existsSync(goneTar)).toBe(false);
		expect(
			existsSync(join(root, "proj", "validate-jobs", "freshjob", "target.tar")),
		).toBe(true);
		expect(existsSync(oldResult)).toBe(true);
		expect(readFileSync(oldResult, "utf8")).toBe('{"ok":1}');
		expect(lstatSync(link).isSymbolicLink()).toBe(true);
		expect(existsSync(link)).toBe(true);
		expect(readFileSync(link, "utf8")).toBe('{"ok":1}');
		expect(existsSync(probeTar)).toBe(true);
		expect(existsSync(flatTar)).toBe(true);
		expect(existsSync(deepTar)).toBe(true);
	});

	test("a missing data root returns nothing instead of throwing", () => {
		expect(sweepValidateTargetTars(join(root, "absent-root"))).toEqual([]);
	});

	test("a validate-jobs that is a link to a folder outside stays closed", () => {
		const dataRoot = mkdtempSync(join(tmpdir(), "sweepval-link1-"));
		const outside = mkdtempSync(join(tmpdir(), "sweepval-out1-"));
		try {
			const oldTar = join(outside, "oldjob", "target.tar");
			mkdirSync(join(outside, "oldjob"), { recursive: true });
			writeFileSync(oldTar, "OUT");
			utimesSync(oldTar, old, old);
			mkdirSync(join(dataRoot, "proj"), { recursive: true });
			symlinkSync(outside, join(dataRoot, "proj", "validate-jobs"));
			// The link is refused at the walk, so nothing is swept anywhere.
			expect(sweepValidateTargetTars(dataRoot)).toEqual([]);
			// The old copy outside the data root survives.
			expect(existsSync(oldTar)).toBe(true);
		} finally {
			for (const p of [dataRoot, outside])
				rmSync(p, { recursive: true, force: true, maxRetries: 5 });
		}
	});

	test("a job folder that is a link to a folder outside stays closed", () => {
		const dataRoot = mkdtempSync(join(tmpdir(), "sweepval-link2-"));
		const outside = mkdtempSync(join(tmpdir(), "sweepval-out2-"));
		try {
			const oldTar = join(outside, "oldjob", "target.tar");
			mkdirSync(join(outside, "oldjob"), { recursive: true });
			writeFileSync(oldTar, "OUT");
			utimesSync(oldTar, old, old);
			mkdirSync(join(dataRoot, "proj", "validate-jobs"), { recursive: true });
			symlinkSync(outside, join(dataRoot, "proj", "validate-jobs", "linkjob"));
			// The linked job folder skips; nothing outside the data root is hit.
			expect(sweepValidateTargetTars(dataRoot)).toEqual([]);
			expect(existsSync(oldTar)).toBe(true);
		} finally {
			for (const p of [dataRoot, outside])
				rmSync(p, { recursive: true, force: true, maxRetries: 5 });
		}
	});
});

describe("tmpDiskSpace (OTTR-1676 send-back 2)", () => {
	test("reads bavail of the injected statfs result, never bfree", () => {
		const GIB = 1024 ** 3;
		// One fixture statfs result: bfree carries the root-only reserve, bavail
		// is what the project users can spend (the turns hit ENOSPC first).
		const result = {
			frsize: 4096,
			blocks: (500 * GIB) / 4096,
			bfree: (200 * GIB) / 4096,
			bavail: (100 * GIB) / 4096,
		} as unknown as StatsFs;
		const space = tmpDiskSpace("/data", () => result);
		expect(space).not.toBeNull();
		expect(space!.freeBytes).toBe(result.bavail * result.frsize);
		expect(space!.totalBytes).toBe(result.blocks * result.frsize);
		// The root reserve must not ride in: bfree is twice bavail here.
		expect(space!.freeBytes).toBeLessThan(result.bfree * result.frsize);
	});

	test("a failing statfs answers null", () => {
		expect(
			tmpDiskSpace("/data", () => {
				throw new Error("ENOSENT");
			}),
		).toBeNull();
	});
});

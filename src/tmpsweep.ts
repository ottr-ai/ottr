import {
	type Dirent,
	lstatSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	type Stats,
	type StatsFs,
	statfsSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { type Dir, openBelow, withDir } from "./confine.ts";
import { removeTree } from "./projectTree.ts";

/** OTTR-754: 6 h (OTTR-1710). A top-level entry older than this goes, live
 * holds aside. The same window is the liveness marker's freshness window: the
 * hourly tick refreshes a live run's marker first (src/worker.ts), so a live
 * marker never reads older than about one hour. */
const AGE_MS = 6 * 60 * 60 * 1000;

/** OTTR-1295: the scratch liveness marker rides beside its scratch, one `.live`
 * suffix on the scratch's basename. The daemon owns the marker; the sweep only
 * reads its mtime. */
const RUN_MARKER_SUFFIX = ".live";

/** OTTR-1295: the marker path for a run's scratch — for example
 * `<tmp>/run-<id>-<rand>.live` beside `<tmp>/run-<id>-<rand>`. */
export function runMarkerPath(scratchPath: string): string {
	return `${scratchPath}${RUN_MARKER_SUFFIX}`;
}

/** OTTR-1295: create or refresh a run's liveness marker (mtime = now). Best
 * effort: a failed marker leaves the run with the pre-marker guards only, and
 * never fails the run or the sweep tick. */
export function touchRunMarker(scratchPath: string): void {
	const path = runMarkerPath(scratchPath);
	try {
		const now = new Date();
		utimesSync(path, now, now);
		return;
	} catch {
		// absent — create below
	}
	try {
		writeFileSync(path, `${basename(scratchPath)}\n`);
	} catch {
		// unwritable parent: the run keeps the pre-marker guards
	}
}

/** OTTR-1295: create or refresh every listed run's marker; one failed marker
 * never stops the others. The tick calls this for its own live runs' scratches
 * before its sweep passes. */
export function touchRunMarkers(scratches: readonly string[]): void {
	for (const scratch of scratches) touchRunMarker(scratch);
}

/** OTTR-1295: true when a fresh (younger than the age TTL) marker guards the
 * entry, so its owning run is live on some daemon sharing this root. A stale
 * marker — its owner crashed or stopped refreshing — guards nothing and is
 * left to the uniform age rule. */
function freshRunMarker(entryPath: string, now: number): boolean {
	try {
		return now - lstatSync(runMarkerPath(entryPath)).mtimeMs < AGE_MS;
	} catch {
		return false;
	}
}

/** OTTR-1211: how far a kernel-assigned inode timestamp may sit behind the sweep
 * process's Date.now(). The two clocks skew by a few ms in these containers
 * (observed ±4 ms), so a run's start can read a hair NEWER than the birth mtime
 * of the very scratch the same run created a moment before — a quiet scratch
 * would then fail `start <= newest` and the daily tick would delete a live
 * run's TMPDIR. 5 s of slack only widens the keep side of the guard and stays
 * negligible against the 6 h TTL. */
export const SWEEP_CLOCK_SKEW_MS = 5_000;

export interface SweptTmpEntry {
	name: string;
	bytes: number;
}

export interface TmpDiskSpace {
	freeBytes: number;
	totalBytes: number;
}

// OTTR-754: self-reported /tmp space for the board's disk gate. null when statfs fails.
export function tmpDiskSpace(
	path: string = "/tmp",
	statfs: (path: string) => StatsFs = statfsSync,
): TmpDiskSpace | null {
	try {
		const s = statfs(path);
		return { freeBytes: s.bavail * s.frsize, totalBytes: s.blocks * s.frsize };
	} catch {
		return null;
	}
}

/** Human units B..PiB, one decimal below 100, no deps: 536870912 -> "512 MiB". */
export function formatBytes(n: number): string {
	const units = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"] as const;
	let v = n;
	let u = 0;
	while (v >= 1024 && u < units.length - 1) {
		v /= 1024;
		u++;
	}
	const shown = v >= 100 ? Math.round(v) : Math.round(v * 10) / 10;
	return `${shown} ${units[u]}`;
}

/** Newest mtime inside the entry, recursive over lstat (never follows symlinks).
 * A plain file or symlink entry counts with its own mtime; null when unreadable. */
function newestMtime(entryPath: string): number | null {
	let st: Stats;
	try {
		st = lstatSync(entryPath);
	} catch {
		return null;
	}
	let newest: number | null = st.mtimeMs;
	if (!st.isDirectory()) return newest;
	let entries: string[];
	try {
		entries = readdirSync(entryPath);
	} catch {
		return newest;
	}
	for (const name of entries) {
		const p = join(entryPath, name);
		let inner: Stats;
		try {
			inner = lstatSync(p);
		} catch {
			continue; // vanished mid-walk
		}
		const nested = inner.isDirectory() ? newestMtime(p) : inner.mtimeMs;
		if (nested !== null && nested > newest) newest = nested;
	}
	return newest;
}

// OTTR-754: paths a live process holds open via /proc, read-only — the sweep never signals.
// OTTR-1211: exported for the cache sweep, which honors the same holds.
export function liveHeldPaths(procRoot: string): Set<string> {
	const held = new Set<string>();
	let pids: string[];
	try {
		pids = readdirSync(procRoot);
	} catch {
		return held;
	}
	for (const name of pids) {
		if (!/^\d+$/.test(name)) continue;
		collectFdLinks(join(procRoot, name), held);
		collectCwdLink(join(procRoot, name), held);
		collectArgvPaths(join(procRoot, name), held);
		collectExeLink(join(procRoot, name), held);
	}
	return held;
}

/** The readlink targets of one pid's open fds; unreadable fd dir: skip silently. */
function collectFdLinks(pidDir: string, held: Set<string>): void {
	let fds: string[];
	try {
		fds = readdirSync(join(pidDir, "fd"));
	} catch {
		return;
	}
	for (const fd of fds) {
		const target = readDeletedLink(join(pidDir, "fd", fd));
		if (target !== null) held.add(target);
	}
}

/** One pid's cwd readlink target; unreadable cwd: skip silently. */
function collectCwdLink(pidDir: string, held: Set<string>): void {
	const target = readDeletedLink(join(pidDir, "cwd"));
	if (target !== null) held.add(target);
}

/** OTTR-1211: the absolute paths in one pid's argv (NUL-separated cmdline). A process
 * whose program or config path sits inside an entry holds it; unreadable cmdline
 * (kernel thread, exited pid): skip silently. Non-path args never match an entry. */
function collectArgvPaths(pidDir: string, held: Set<string>): void {
	let text: string;
	try {
		text = readFileSync(join(pidDir, "cmdline"), "utf8");
	} catch {
		return;
	}
	for (const arg of text.split("\0")) {
		if (arg.startsWith("/")) held.add(arg);
	}
}

/** One pid's exe readlink target: the real program even under a renamed argv[0]. */
function collectExeLink(pidDir: string, held: Set<string>): void {
	const target = readDeletedLink(join(pidDir, "exe"));
	if (target !== null) held.add(target);
}

/** A readlink target with the kernel's " (deleted)" marker stripped; null when unreadable. */
function readDeletedLink(link: string): string | null {
	const DELETED = " (deleted)";
	try {
		let target = readlinkSync(link);
		if (target.endsWith(DELETED)) target = target.slice(0, -DELETED.length);
		return target;
	} catch {
		return null;
	}
}

/**
 * OTTR-754: uniform rule for every top-level entry of root (no prefix list — prefixed
 * entries are just entries). Removes an entry only when its newest inner mtime is at
 * least AGE_MS old, no live process holds a link into it, and no live turn of this
 * worker started at or before that mtime. Returns what was removed with its byte sum.
 */
export function sweepTmpDirs(
	root: string = tmpdir(),
	opts?: {
		procRoot?: string;
		liveTurnStarts?: readonly number[];
		/** Only for tests: the clock, so a fixture can age an entry past the TTL
		 * without waiting. */
		now?: number;
	},
): SweptTmpEntry[] {
	let entries: string[];
	try {
		entries = readdirSync(root);
	} catch {
		return [];
	}
	const held = [...liveHeldPaths(opts?.procRoot ?? "/proc")];
	const starts = opts?.liveTurnStarts ?? [];
	const now = opts?.now ?? Date.now();
	const swept: SweptTmpEntry[] = [];
	for (const name of entries) {
		if (name === "." || name === "..") continue;
		try {
			const sweptEntry = sweepEntry(root, name, held, starts, now);
			if (sweptEntry !== null) swept.push(sweptEntry);
		} catch {
			// Busy or vanished entry: leave it for the next sweep.
		}
	}
	return swept;
}

/** OTTR-1211: one sweep pass that logs each removal with its size — the one pass the
 * worker daemon (src/worker.ts) and the server (src/server.ts) both run hourly and at
 * boot, so a deleted entry's name and bytes stay visible on the process's own console. */
export function sweepTmpDirsLogged(
	root: string = tmpdir(),
	opts?: {
		procRoot?: string;
		liveTurnStarts?: readonly number[];
		now?: number;
	},
): SweptTmpEntry[] {
	const swept = sweepTmpDirs(root, opts);
	for (const { name, bytes } of swept)
		console.log(`sweep: removed ${name} (${formatBytes(bytes)})`);
	return swept;
}

/** The boot and hourly pass over the system temp dir. It runs only where Ottr alone uses that
 * dir: in the image (OTTR_OWN_TMP, Dockerfile.worker), as the container's root. On a normal
 * computer every program keeps files there, and a board that a turn starts in a worker is
 * not root. */
export function sweepSystemTmp(
	liveTurnStarts: readonly number[],
	uid = process.getuid?.(),
): void {
	if (process.env.OTTR_OWN_TMP === "1" && uid === 0)
		sweepTmpDirsLogged(tmpdir(), { liveTurnStarts });
}

/** OTTR-1693: what one validate-jobs sweep pass removed: the tar's path, its
 *  project and job folder under the data root, and its size. */
export interface SweptValidateTar {
	project: string;
	job: string;
	path: string;
	bytes: number;
}

/**
 * OTTR-1693: a sandbox job's staged project copy must not outlive the job.
 * runSandboxJob deletes target.tar when the runner answers (src/sandboxRun.ts);
 * a copy from a server that died mid-job, or from before that rule, stays
 * until this pass. It removes only a regular file named exactly "target.tar"
 * directly in a job folder of <dataRoot>/<project>/validate-jobs, and only
 * when the file's own mtime is at least AGE_MS old. The walk opens every
 * folder below the data root without following a link (src/confine.ts): a
 * link at any level throws there and the entry skips, so nothing is deleted
 * through a link to a folder outside the data root; a symlink named
 * target.tar, and everything it points to, stays. result.json and every other
 * name, folder kind (omp-probe-jobs and the rest), and depth stays. One
 * unreadable or vanished entry skips; the pass never throws, so a failed item
 * only waits for the next hourly tick.
 */
export function sweepValidateTargetTars(dataRoot: string): SweptValidateTar[] {
	const now = Date.now();
	const swept: SweptValidateTar[] = [];
	let projects: Dirent[];
	try {
		projects = readdirSync(dataRoot, { withFileTypes: true });
	} catch {
		return swept;
	}
	for (const project of projects) {
		if (!project.isDirectory()) continue;
		// The confine walk opens every component below the data root and follows
		// no link: a validate-jobs or a job folder that is a link throws there,
		// and the entry skips — nothing is deleted through a link to a folder
		// outside the data root.
		try {
			withDir(
				dataRoot,
				join(dataRoot, project.name, "validate-jobs"),
				{},
				(jobsDir) => {
					for (const job of jobsDir.list()) {
						let jobDir: Dir | null = null;
						try {
							jobDir = openBelow(jobsDir, job);
							// The record keeps the lexical path; lstat and unlink run
							// through the opened job folder (at), so no parent resolves
							// again, and a swap between the two calls can only ever
							// touch the one name inside this folder.
							const atTar = jobDir.at("target.tar");
							let st: Stats;
							try {
								// lstat: a link named target.tar never counts as the copy.
								st = lstatSync(atTar);
							} catch {
								continue; // no tar staged here, or it vanished mid-pass
							}
							if (!st.isFile() || now - st.mtimeMs < AGE_MS) continue;
							const bytes = st.size;
							try {
								unlinkSync(atTar);
							} catch {
								continue; // busy or gone: the next sweep retries
							}
							swept.push({
								project: project.name,
								job,
								path: join(
									dataRoot,
									project.name,
									"validate-jobs",
									job,
									"target.tar",
								),
								bytes,
							});
						} catch {
						} finally {
							jobDir?.close();
						}
					}
				},
			);
		} catch {}
	}
	return swept;
}

/** OTTR-1693: the logged validate-jobs pass — the server's boot and hourly tick
 *  (src/server.ts), so a deleted copy's name and bytes stay on the console. */
export function sweepValidateTargetTarsLogged(
	dataRoot: string,
): SweptValidateTar[] {
	const swept = sweepValidateTargetTars(dataRoot);
	for (const { path, bytes } of swept)
		console.log(`sweep: removed ${path} (${formatBytes(bytes)})`);
	return swept;
}

/** The sweep decision for one top-level entry; null when it stays. The removal
 *  runs here, through removeTree, so a read-only project tree snapshot goes too. */
function sweepEntry(
	root: string,
	name: string,
	held: readonly string[],
	starts: readonly number[],
	now: number,
): SweptTmpEntry | null {
	const entryPath = join(root, name);
	const newest = newestMtime(entryPath);
	if (newest === null || now - newest < AGE_MS) return null;
	// SWEEP_CLOCK_SKEW_MS: a kernel mtime may sit a few ms behind this process's
	// clock, so `start <= newest` alone would miss the birth mtime of a live run's
	// own just-created scratch (see the constant's comment).
	if (starts.some((start) => start - SWEEP_CLOCK_SKEW_MS <= newest))
		return null;
	// OTTR-1295: a per-card scratch whose fresh liveness marker names it belongs
	// to a run that is live on another daemon sharing this root (the shared
	// turn-homes volume) — this container's starts and /proc cannot see it.
	if (name.startsWith("run-") && freshRunMarker(entryPath, now)) return null;
	if (held.some((h) => h === entryPath || h.startsWith(`${entryPath}/`)))
		return null;
	const bytes = sumFileBytes(entryPath);
	removeTree(entryPath);
	return { name, bytes };
}

/** Sum of lstat sizes of all regular files under the entry (walk before deleting).
 * OTTR-1211: exported for the cache sweep's cap check. */
export function sumFileBytes(entryPath: string): number {
	let bytes = 0;
	let st: Stats;
	try {
		st = lstatSync(entryPath);
	} catch {
		return 0;
	}
	if (st.isFile()) return st.size;
	let entries: string[];
	try {
		entries = readdirSync(entryPath);
	} catch {
		return 0;
	}
	for (const name of entries) {
		const p = join(entryPath, name);
		try {
			const s = lstatSync(p);
			if (s.isFile()) bytes += s.size;
			else if (s.isDirectory()) bytes += sumFileBytes(p);
		} catch {
			// vanished mid-walk
		}
	}
	return bytes;
}

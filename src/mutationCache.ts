import { randomBytes } from "node:crypto";
import {
	closeSync,
	fstatSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	type Stats,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
	openRegularBelow,
	readBelow,
	scanDir,
	trustedAnchor,
	withDir,
	writeBelow,
} from "./confine.ts";

/**
 * The board-side persistence of the Stryker incremental caches
 * (docs/specs/mutation-cache.md): one folder per project in the server-only
 * project state, seeded into review worktrees before the turn and copied back
 * after it settles, so a review run reuses the verdicts of the last one. A
 * green Review button run also commits the folder as a git snapshot at
 * `.mutation-cache/`, and the seed falls back to that snapshot for each name
 * the board folder lacks (OTTR-1488).
 */

/** The worktree-relative dir the Stryker configs write their caches into. */
export const MUTATION_CACHE_REPORTS_DIR = "reports";

/** Repo-relative exclude pattern that hides the cache files from git status. */
export const MUTATION_CACHE_EXCLUDE = "reports/stryker-incremental-*.json";

/** The seed's and copy-back's size cap for one cache file. OTTR-1527 raised it from
 * 50 MiB: the turn config's cache measured 73,532,356 bytes (13,534 mutants, main
 * 644ef3743), and 128 MiB leaves about 1.8x headroom for src/turn.ts to grow. */
export const MUTATION_CACHE_MAX_BYTES = 128 * 1024 * 1024;

/** The refusal reason for a cache file over the cap: names its size. */
const tooLarge = (size: number): string =>
	`${size} bytes, larger than ${MUTATION_CACHE_MAX_BYTES} bytes`;

/** The repo-relative dir that holds the git snapshot of the board caches. */
export const MUTATION_CACHE_SNAPSHOT_DIR = ".mutation-cache";

/** The snapshot's size cap for one committed file (OTTR-1488 gate assumption). */
export const MUTATION_CACHE_SNAPSHOT_MAX_BYTES = 10 * 1024 * 1024;

export const MUTATION_CACHE_SNAPSHOT_SUBJECT =
	"chore: snapshot the Stryker incremental caches";

/** Only these names travel, in either direction. */
const CACHE_NAME_RE = /^stryker-incremental.*\.json$/;

const errCode = (err: unknown): string | undefined =>
	(err as NodeJS.ErrnoException | undefined)?.code;

const reason = (err: unknown): string =>
	err instanceof Error ? err.message : String(err);

export interface CacheTransferLog {
	log?: (line: string) => void | Promise<void>;
}

export interface SeedResult {
	seeded: string[];
	skipped: string[];
	/** The names of `seeded` that came from the git snapshot. */
	fromSnapshot: string[];
}

export interface CopyBackResult {
	copied: string[];
	refused: { name: string; reason: string }[];
}

/** Size and mtime of the regular file at `file` below `anchor`, read through
 * the anchored walk (a symlink or a non-regular entry throws, never a follow);
 * null when the file or a parent is missing. */
function statBelow(
	anchor: string,
	file: string,
): { size: number; mtimeMs: number } | null {
	let fd: number;
	try {
		fd = openRegularBelow(anchor, file);
	} catch (err) {
		if (errCode(err) === "ENOENT") return null;
		throw err;
	}
	try {
		const st = fstatSync(fd);
		return { size: st.size, mtimeMs: st.mtimeMs };
	} finally {
		closeSync(fd);
	}
}

/** The entry names of one dir below `anchor`, listed through the confine walk:
 * a planted symlink (or any non-directory) at the dir itself refuses the walk
 * instead of listing what it points at. */
function listBelow(anchor: string, dir: string): string[] {
	return withDir(anchor, dir, {}, (d) => {
		const out: string[] = [];
		const scan = scanDir(d);
		try {
			for (let n = scan.next(); n !== null; n = scan.next()) out.push(n);
		} finally {
			scan.close();
		}
		return out;
	});
}

/** The seedable cache files of `cacheDir`: direct children matching the name
 * pattern that lstat as regular files. A missing dir seeds nothing. */
function cacheFiles(cacheDir: string): string[] {
	let names: string[];
	try {
		names = readdirSync(cacheDir);
	} catch (err) {
		if (errCode(err) === "ENOENT") return [];
		throw err;
	}
	const out: string[] = [];
	for (const name of names) {
		if (!CACHE_NAME_RE.test(name)) continue;
		let st: Stats;
		try {
			st = lstatSync(join(cacheDir, name));
		} catch {
			continue; // vanished between the listing and the lstat
		}
		if (!st.isFile()) continue;
		out.push(name);
	}
	return out.sort();
}

/** One snapshot file's seed into `reports/`, read through the anchored walk: a
 * symlink, a non-regular entry or an oversized file throws, never a follow.
 * "skipped" when the worktree already holds a copy, "gone" when it vanished. */
function seedOneFromSnapshot(
	anchor: string,
	src: string,
	dst: string,
): "seeded" | "skipped" | "gone" {
	const st = statBelow(anchor, src);
	if (st === null) return "gone";
	if (st.size > MUTATION_CACHE_MAX_BYTES) throw new Error(tooLarge(st.size));
	// Any worktree copy wins, whatever its mtime: a snapshot checkout's mtime means nothing.
	if (statBelow(anchor, dst) !== null) return "skipped";
	const bytes = readBelow(anchor, src, MUTATION_CACHE_MAX_BYTES);
	if (bytes === null) return "gone";
	writeBelow(anchor, dst, bytes, "truncate");
	return "seeded";
}

/** Seeds each git snapshot file whose name the board cache lacks (`held`).
 * A refused listing or file logs one line and never fails the seed. */
async function seedFromSnapshot(
	o: { worktreePath: string } & CacheTransferLog,
	anchor: string,
	held: ReadonlySet<string>,
	r: SeedResult,
): Promise<void> {
	const snapshot = join(o.worktreePath, MUTATION_CACHE_SNAPSHOT_DIR);
	const reports = join(o.worktreePath, MUTATION_CACHE_REPORTS_DIR);
	let names: string[];
	try {
		names = listBelow(anchor, snapshot);
	} catch (err) {
		if (errCode(err) === "ENOENT") return;
		// A planted symlink or FIFO at the snapshot dir itself: refuse once, and
		// never list what it points at into the card log.
		await o.log?.(
			`! mutation cache seed: ${MUTATION_CACHE_SNAPSHOT_DIR}/ unreadable: ${reason(err)}`,
		);
		return;
	}
	for (const name of names.sort()) {
		if (!CACHE_NAME_RE.test(name) || held.has(name)) continue;
		let out: "seeded" | "skipped" | "gone";
		try {
			out = seedOneFromSnapshot(
				anchor,
				join(snapshot, name),
				join(reports, name),
			);
		} catch (err) {
			await o.log?.(
				`! mutation cache seed: refused snapshot ${name}: ${reason(err)}`,
			);
			continue;
		}
		if (out === "skipped") r.skipped.push(name);
		if (out !== "seeded") continue;
		r.seeded.push(name);
		r.fromSnapshot.push(name);
	}
	if (r.fromSnapshot.length > 0)
		await o.log?.(
			`+ mutation cache: seeded from the git snapshot ${r.fromSnapshot.join(", ")}`,
		);
}

/**
 * Copies the saved cache files into the worktree's `reports/` dir. A file the
 * worktree already holds at the same mtime or newer is skipped, so a fresher
 * in-worktree cache (a killed earlier run) is never clobbered. The copy
 * preserves the saved file's times, which is what makes the copy-back's
 * "newer" comparison stateless. Then each name the board cache lacks seeds
 * from the worktree's git snapshot (`.mutation-cache/`), unless `reports/`
 * already holds it; the copy-back later saves it into the board cache.
 * Returns the seeded and skipped names.
 */
export async function seedMutationCache(
	o: {
		cacheDir: string;
		worktreePath: string;
	} & CacheTransferLog,
): Promise<SeedResult> {
	const r: SeedResult = { seeded: [], skipped: [], fromSnapshot: [] };
	const anchor = trustedAnchor(o.worktreePath);
	const reports = join(o.worktreePath, MUTATION_CACHE_REPORTS_DIR);
	const held = cacheFiles(o.cacheDir);
	for (const name of held) {
		const src = join(o.cacheDir, name);
		const st = lstatSync(src);
		if (st.size > MUTATION_CACHE_MAX_BYTES) {
			await o.log?.(
				`! mutation cache seed: skipped ${name}: ${tooLarge(st.size)}`,
			);
			continue;
		}
		const at = statBelow(anchor, join(reports, name));
		if (at !== null && at.mtimeMs >= st.mtimeMs) {
			r.skipped.push(name);
			continue;
		}
		const dst = join(reports, name);
		writeBelow(anchor, dst, readFileSync(src), "truncate");
		utimesSync(dst, st.atime, st.mtime);
		r.seeded.push(name);
	}
	if (r.seeded.length > 0)
		await o.log?.(`+ mutation cache: seeded ${r.seeded.join(", ")}`);
	await seedFromSnapshot(o, anchor, new Set(held), r);
	return r;
}

/** The board cache files a green review commits as the git snapshot: the
 * seedable files of `cacheDir` with their bytes, and the ones over
 * MUTATION_CACHE_SNAPSHOT_MAX_BYTES refused with their size. A missing dir
 * yields nothing. Sorted by name. */
export function collectSnapshotFiles(cacheDir: string): {
	files: { name: string; content: Buffer; size: number }[];
	refused: { name: string; size: number; reason: string }[];
} {
	const files: { name: string; content: Buffer; size: number }[] = [];
	const refused: { name: string; size: number; reason: string }[] = [];
	for (const name of cacheFiles(cacheDir)) {
		const file = join(cacheDir, name);
		const { size } = lstatSync(file);
		if (size > MUTATION_CACHE_SNAPSHOT_MAX_BYTES) {
			refused.push({
				name,
				size,
				reason: `larger than ${MUTATION_CACHE_SNAPSHOT_MAX_BYTES} bytes`,
			});
			continue;
		}
		const content = readFileSync(file);
		files.push({ name, content, size: content.length });
	}
	return { files, refused };
}

/** The snapshot commit message: the subject, a blank line, then one
 * "<name>: <size> bytes" line per committed file. */
export function snapshotMessage(
	files: readonly { name: string; size: number }[],
): string {
	const body = files.map((f) => `${f.name}: ${f.size} bytes`).join("\n");
	return `${MUTATION_CACHE_SNAPSHOT_SUBJECT}\n\n${body}`;
}

/** One matching cache file's copy-back: the stat checks, the mtime gate and the
 * atomic write. Pushes the refusal when it declines the file. True when copied. */
async function copyOne(
	o: { cacheDir: string } & CacheTransferLog,
	anchor: string,
	file: string,
	name: string,
	refused: { name: string; reason: string }[],
): Promise<boolean> {
	const decline = (r: string): void => {
		refused.push({ name, reason: r });
	};
	let size: number;
	let mtimeMs: number;
	try {
		const st = statBelow(anchor, file);
		if (st === null) return false; // vanished between the listing and the open
		({ size, mtimeMs } = st);
	} catch (err) {
		decline(reason(err));
		return false;
	}
	if (size > MUTATION_CACHE_MAX_BYTES) {
		decline(tooLarge(size));
		return false;
	}
	const dst = join(o.cacheDir, name);
	let savedAt: number | null = null;
	try {
		const st = lstatSync(dst);
		if (!st.isFile()) {
			decline("the saved entry is not a regular file");
			return false;
		}
		savedAt = st.mtimeMs;
	} catch (err) {
		if (errCode(err) !== "ENOENT") {
			decline(reason(err));
			return false;
		}
	}
	if (savedAt !== null && mtimeMs <= savedAt) return false; // not newer: keep the saved cache
	try {
		const bytes = readBelow(anchor, file, size);
		if (bytes === null) return false; // vanished between the stat and the read
		mkdirSync(o.cacheDir, { recursive: true });
		const tmp = join(
			o.cacheDir,
			`.tmp-${name}-${Date.now()}-${randomBytes(6).toString("hex")}`,
		);
		try {
			writeFileSync(tmp, bytes, { flag: "wx" });
			renameSync(tmp, dst);
		} catch (err) {
			try {
				unlinkSync(tmp);
			} catch {
				// the rename may have landed after all; never mask its error
			}
			throw err;
		}
		return true;
	} catch (err) {
		decline(reason(err));
		return false;
	}
}

/**
 * Copies each direct child of the worktree's `reports/` whose name matches
 * `stryker-incremental*.json` into the cache folder, when it is newer than the
 * saved copy (or the cache folder has no copy yet). Accepts only regular files
 * (no symlink is followed at any component below the worktree anchor), only
 * direct children of `reports/`, only matching names, and only files of at
 * most MUTATION_CACHE_MAX_BYTES; a refused entry is logged with its reason and
 * left alone. Writes the cache folder atomically (temp file, then rename), so
 * a parallel review card's copy-back cannot tear a file: the last writer wins.
 */
export async function copyBackMutationCache(
	o: {
		cacheDir: string;
		worktreePath: string;
	} & CacheTransferLog,
): Promise<CopyBackResult> {
	const copied: string[] = [];
	const refused: { name: string; reason: string }[] = [];
	const anchor = trustedAnchor(o.worktreePath);
	const reports = join(o.worktreePath, MUTATION_CACHE_REPORTS_DIR);
	let names: string[];
	try {
		names = listBelow(anchor, reports);
	} catch (err) {
		if (errCode(err) === "ENOENT") return { copied, refused };
		// A planted symlink or FIFO at reports/ itself: refuse once, and never
		// list what it points at into the card log.
		await o.log?.(`! mutation cache: reports/ unreadable: ${reason(err)}`);
		return { copied, refused };
	}
	for (const name of names.sort()) {
		if (!CACHE_NAME_RE.test(name)) {
			refused.push({
				name,
				reason: "not a stryker-incremental*.json cache file",
			});
			continue;
		}
		if (await copyOne(o, anchor, join(reports, name), name, refused))
			copied.push(name);
	}
	if (copied.length > 0)
		await o.log?.(`+ mutation cache: kept ${copied.join(", ")}`);
	for (const r of refused)
		await o.log?.(`! mutation cache: refused ${r.name}: ${r.reason}`);
	return { copied, refused };
}

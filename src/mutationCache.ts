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
 * after it settles, so a review run reuses the verdicts of the last one.
 */

/** The worktree-relative dir the Stryker configs write their caches into. */
export const MUTATION_CACHE_REPORTS_DIR = "reports";

/** Repo-relative exclude pattern that hides the cache files from git status. */
export const MUTATION_CACHE_EXCLUDE = "reports/stryker-incremental-*.json";

/** The copy-back's size cap for one cache file (OTTR-1444 gate assumption). */
export const MUTATION_CACHE_MAX_BYTES = 50 * 1024 * 1024;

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

/**
 * Copies the saved cache files into the worktree's `reports/` dir. A file the
 * worktree already holds at the same mtime or newer is skipped, so a fresher
 * in-worktree cache (a killed earlier run) is never clobbered. The copy
 * preserves the saved file's times, which is what makes the copy-back's
 * "newer" comparison stateless. Returns the seeded and skipped names.
 */
export async function seedMutationCache(
	o: {
		cacheDir: string;
		worktreePath: string;
	} & CacheTransferLog,
): Promise<SeedResult> {
	const seeded: string[] = [];
	const skipped: string[] = [];
	const anchor = trustedAnchor(o.worktreePath);
	const reports = join(o.worktreePath, MUTATION_CACHE_REPORTS_DIR);
	for (const name of cacheFiles(o.cacheDir)) {
		const src = join(o.cacheDir, name);
		const st = lstatSync(src);
		if (st.size > MUTATION_CACHE_MAX_BYTES) {
			await o.log?.(
				`! mutation cache seed: skipped ${name}: larger than ${MUTATION_CACHE_MAX_BYTES} bytes`,
			);
			continue;
		}
		const at = statBelow(anchor, join(reports, name));
		if (at !== null && at.mtimeMs >= st.mtimeMs) {
			skipped.push(name);
			continue;
		}
		const dst = join(reports, name);
		writeBelow(anchor, dst, readFileSync(src), "truncate");
		utimesSync(dst, st.atime, st.mtime);
		seeded.push(name);
	}
	if (seeded.length > 0)
		await o.log?.(`+ mutation cache: seeded ${seeded.join(", ")}`);
	return { seeded, skipped };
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
		decline(`larger than ${MUTATION_CACHE_MAX_BYTES} bytes`);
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

import {
	chmodSync,
	chownSync,
	constants,
	copyFileSync,
	lstatSync,
	mkdirSync,
	readdirSync,
} from "node:fs";
import { join } from "node:path";
import { boardOmpHome } from "./login.ts";
import type { TurnIdentity } from "./turnUid.ts";

/** Board-owned seed store for merge-turn caches (docs/specs/cache-seeds.md). */
export function cacheSeedRoot(home: string = boardOmpHome()): string {
	return join(home, ".ottr", "cache-seeds");
}

/** A store entry root may copy: real dir/file, trusted owner, no group/other write. */
function trustedEntry(path: string, dir: boolean): number {
	const st = lstatSync(path);
	if (dir ? !st.isDirectory() : !st.isFile())
		throw new Error(
			`cache seed: not a regular ${dir ? "directory" : "file"}: ${path}`,
		);
	const euid = process.geteuid?.() ?? 0;
	if (st.uid !== 0 && st.uid !== euid)
		throw new Error(`cache seed: foreign owner ${st.uid}: ${path}`);
	if ((st.mode & 0o022) !== 0)
		throw new Error(`cache seed: group or other writable: ${path}`);
	return st.size;
}

/**
 * Copies `<root>/<project>/xdg` into a fresh merge XDG_CACHE_HOME. lstat-only
 * walk: a link or special file throws instead of being followed.
 */
export function seedMergeCache(
	root: string,
	project: string,
	xdgCache: string,
	ids: TurnIdentity,
): { files: number; bytes: number } {
	const projectDir = join(root, project);
	const xdg = join(projectDir, "xdg");
	try {
		lstatSync(xdg);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT")
			return { files: 0, bytes: 0 };
		throw error;
	}
	for (const dir of [root, projectDir, xdg]) trustedEntry(dir, true);
	let files = 0;
	let bytes = 0;
	const walk = (src: string, dst: string, top: boolean): void => {
		for (const name of readdirSync(src)) {
			const from = join(src, name);
			const to = join(dst, name);
			if (top && name === "omp")
				throw new Error(`cache seed: omp cache is never seeded: ${from}`);
			if (lstatSync(from).isDirectory()) {
				trustedEntry(from, true);
				mkdirSync(to, { mode: 0o700 });
				chownSync(to, ids.uid, ids.gid);
				chmodSync(to, 0o700);
				walk(from, to, false);
			} else {
				bytes += trustedEntry(from, false);
				copyFileSync(from, to, constants.COPYFILE_EXCL);
				chownSync(to, ids.uid, ids.gid);
				chmodSync(to, 0o444);
				files++;
			}
		}
	};
	walk(xdg, xdgCache, true);
	return { files, bytes };
}

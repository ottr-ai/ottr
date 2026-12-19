/**
 * The read_project_tree snapshot (docs/specs/project-tree-snapshot.md): the
 * shared request rules, the turn-side extraction into a read-only tree, and
 * the removal that undoes the read-only modes. A leaf module (node builtins
 * only): extension/tracker.ts loads it standalone, and the board's route
 * (src/app.ts) and the scratch removals (src/runner.ts, src/workers.ts,
 * src/tmpsweep.ts) share it.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	renameSync,
	rmSync,
	type Stats,
} from "node:fs";
import { join } from "node:path";

/** The board refuses an archive above this size (413). */
export const PROJECT_TREE_MAX_BYTES = 256 * 1024 * 1024;

/** The response header that names the archived commit. */
export const PROJECT_TREE_COMMIT_HEADER = "x-ottr-commit";

/** The scratch subdirectory that holds every snapshot of one run. */
export const PROJECT_TREE_DIR = "ottr-project-tree";

const SHA_REF = /^[0-9a-f]{7,64}$/;
const FULL_SHA = /^([0-9a-f]{40}|[0-9a-f]{64})$/;

/** The request's ref: "main" (the default) or a lowercase hex sha of 7 to 64
 *  characters; an error text for anything else. Only hex reaches git, so a ref
 *  can never act as an option or a revision expression. */
export function projectTreeRef(
	ref: unknown,
): { ref: string } | { error: string } {
	if (ref === undefined || ref === null || ref === "") return { ref: "main" };
	if (typeof ref !== "string")
		return { error: "ref must be main or a commit sha" };
	const r = ref.trim();
	if (r === "main" || SHA_REF.test(r)) return { ref: r };
	return { error: "ref must be main or a commit sha (7 to 64 hex characters)" };
}

/** True for a full 40- or 64-character sha: the only commit form a snapshot names. */
export function isFullSha(sha: string): boolean {
	return FULL_SHA.test(sha);
}

/** The snapshot directory of one project at one commit, inside `tmp`. The
 *  project segment keeps only safe characters, and the "-<sha>" suffix keeps it
 *  from being "." or "..". */
export function projectTreePath(
	tmp: string,
	project: string,
	sha: string,
): string {
	const safe = project.replace(/[^A-Za-z0-9._-]/g, "_");
	return join(tmp, PROJECT_TREE_DIR, `${safe}-${sha}`);
}

/** Removes the write bits from every file and sets every directory to 0555,
 *  children first. Symlinks keep their target untouched: readdir's Dirent is
 *  lstat-based, so a link is never followed. */
export function lockTree(dir: string): void {
	for (const ent of readdirSync(dir, { withFileTypes: true })) {
		const p = join(dir, ent.name);
		if (ent.isDirectory()) lockTree(p);
		else if (ent.isFile()) chmodSync(p, lstatSync(p).mode & 0o555);
	}
	chmodSync(dir, 0o555);
}

/** Gives every real directory below `dir` (and `dir`) its owner write and
 *  search bits back, parents first, so rm can unlink their entries. */
function unlockDirs(dir: string): void {
	let st: Stats;
	try {
		st = lstatSync(dir);
	} catch {
		return;
	}
	if (!st.isDirectory()) return;
	chmodSync(dir, (st.mode & 0o7777) | 0o700);
	for (const ent of readdirSync(dir, { withFileTypes: true }))
		if (ent.isDirectory()) unlockDirs(join(dir, ent.name));
}

/** rm -rf that also removes a read-only tree (a snapshot's 0555 directories):
 *  when rm fails with EACCES or EPERM, it restores the owner bits on every
 *  directory and removes again. Other failures throw, like rmSync. */
export function removeTree(path: string): void {
	try {
		rmSync(path, { recursive: true, force: true });
		return;
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code !== "EACCES" && code !== "EPERM") throw err;
	}
	unlockDirs(path);
	rmSync(path, { recursive: true, force: true });
}

/** Extracts a tar into `dest` as a read-only tree. The extraction runs in a
 *  sibling part directory, so a failure leaves no partial snapshot at `dest`.
 *  An existing `dest` stays as it is (the same commit gives the same files). */
export function extractProjectTree(
	tar: Uint8Array,
	dest: string,
): { ok: true } | { ok: false; error: string } {
	if (existsSync(dest)) return { ok: true };
	const part = `${dest}.part-${randomBytes(4).toString("hex")}`;
	try {
		mkdirSync(part, { recursive: true });
		const out = spawnSync(
			"tar",
			["-x", "--no-same-owner", "--no-same-permissions", "-C", part],
			{ input: tar, maxBuffer: 1024 * 1024 },
		);
		if (out.error !== undefined || out.status !== 0) {
			const why =
				out.error?.message ??
				String(out.stderr ?? "")
					.trim()
					.slice(-500);
			removeTree(part);
			return { ok: false, error: `tar exited ${out.status}: ${why}` };
		}
		renameSync(part, dest);
		lockTree(dest);
		return { ok: true };
	} catch (err) {
		removeTree(part);
		return {
			ok: false,
			error: err instanceof Error ? err.message : String(err),
		};
	}
}

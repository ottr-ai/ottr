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

/** A safe path segment: never empty, `.`, `..`, or a separator. */
const SEGMENT = /^[A-Za-z0-9._+-]+$/;
const GROUP = /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/;
const GRADLE_SHA1 = /^[0-9a-f]{1,40}$/;
const METADATA = /^metadata-2\.[0-9]+$/;

export function safeSegment(value: string): boolean {
	return SEGMENT.test(value) && value !== "." && value !== "..";
}

export type GradleArtifact = {
	group: string;
	module: string;
	version: string;
	/** Gradle's SHA-1 segment padded to 40 hex characters. */
	sha1: string;
	file: string;
};

/**
 * Classifies a path below a Gradle `modules-2` dir (docs/specs/cache-seeds.md,
 * Layout): an artifact, a metadata file, lock state, or `null` (out of layout).
 */
export function gradleStoreEntry(
	rel: string,
):
	| { kind: "artifact"; artifact: GradleArtifact }
	| { kind: "metadata" }
	| { kind: "lock" }
	| null {
	const parts = rel.split("/");
	if (!parts.every(safeSegment)) return null;
	const name = parts[parts.length - 1] as string;
	if (name.endsWith(".lock") || name === "gc.properties")
		return { kind: "lock" };
	const [top, group, module, version, sha1, file] = parts;
	if (
		top === "files-2.1" &&
		parts.length === 6 &&
		GROUP.test(group as string) &&
		GRADLE_SHA1.test(sha1 as string)
	)
		return {
			kind: "artifact",
			artifact: {
				group: group as string,
				module: module as string,
				version: version as string,
				sha1: (sha1 as string).padStart(40, "0"),
				file: file as string,
			},
		};
	if (METADATA.test(top as string) && parts.length >= 2)
		return { kind: "metadata" };
	return null;
}

/** Counts of one seed copy. */
type SeedCount = { files: number; bytes: number };

/** How a seed copy checks its source and sets up its copies. */
type CopyRule = {
	/** Throws when `rel` (`/`-joined below the copy root) may not be copied. */
	check: (from: string, rel: string, dir: boolean) => void;
	dirMode: number;
	/** Owner of the copies; absent keeps them owned by the daemon. */
	owner?: TurnIdentity;
};

/**
 * lstat-only copy walk of a seed tree: a link or special file throws instead
 * of being followed, and each copied file gets mode 0444.
 */
function copySeedTree(
	src: string,
	dst: string,
	rel: string,
	rule: CopyRule,
	count: SeedCount,
): void {
	for (const name of readdirSync(src)) {
		const from = join(src, name);
		const to = join(dst, name);
		const path = rel === "" ? name : `${rel}/${name}`;
		const dir = lstatSync(from).isDirectory();
		rule.check(from, path, dir);
		if (dir) {
			trustedEntry(from, true);
			mkdirSync(to, { mode: rule.dirMode });
			if (rule.owner) chownSync(to, rule.owner.uid, rule.owner.gid);
			chmodSync(to, rule.dirMode);
			copySeedTree(from, to, path, rule, count);
		} else {
			count.bytes += trustedEntry(from, false);
			copyFileSync(
				from,
				to,
				constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE,
			);
			if (rule.owner) chownSync(to, rule.owner.uid, rule.owner.gid);
			chmodSync(to, 0o444);
			count.files++;
		}
	}
}

/** Trusted seed tree `<root>/<project>/<tree>`, or `null` when it is absent. */
function seedSource(root: string, project: string, tree: string) {
	const projectDir = join(root, project);
	const src = join(projectDir, tree);
	try {
		lstatSync(src);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
	for (const dir of [root, projectDir, src]) trustedEntry(dir, true);
	return src;
}

/**
 * Copies `<root>/<project>/xdg` into a fresh merge XDG_CACHE_HOME, owned by
 * the turn uid.
 */
export function seedMergeCache(
	root: string,
	project: string,
	xdgCache: string,
	ids: TurnIdentity,
): SeedCount {
	const count = { files: 0, bytes: 0 };
	const xdg = seedSource(root, project, "xdg");
	if (xdg === null) return count;
	copySeedTree(
		xdg,
		xdgCache,
		"",
		{
			check: (from, rel) => {
				if (rel === "omp")
					throw new Error(`cache seed: omp cache is never seeded: ${from}`);
			},
			dirMode: 0o700,
			owner: ids,
		},
		count,
	);
	return count;
}

/** Throws unless `rel` below `gradle/` is `modules-2` or a store entry in it. */
function checkGradleEntry(from: string, rel: string, dir: boolean): void {
	const [top, ...rest] = rel.split("/");
	const kind = dir ? null : gradleStoreEntry(rest.join("/"))?.kind;
	const ok =
		top === "modules-2" &&
		(dir
			? safeSegment(rel.slice(rel.lastIndexOf("/") + 1))
			: kind === "artifact" || kind === "metadata");
	if (!ok) throw new Error(`cache seed: not a gradle store entry: ${from}`);
}

/**
 * Copies `<root>/<project>/gradle` into `target` (it must not exist), a
 * read-only Gradle dependency cache for GRADLE_RO_DEP_CACHE. The copies stay
 * owned by the daemon, so the turn uid can read but not change them
 * (docs/specs/cache-seeds.md, Gradle module store).
 */
export function seedGradleCache(
	root: string,
	project: string,
	target: string,
): SeedCount {
	const count = { files: 0, bytes: 0 };
	const gradle = seedSource(root, project, "gradle");
	if (gradle === null) return count;
	mkdirSync(target, { mode: 0o755 });
	chmodSync(target, 0o755);
	copySeedTree(
		gradle,
		target,
		"",
		{ check: checkGradleEntry, dirMode: 0o755 },
		count,
	);
	return count;
}

import { createHash, randomBytes } from "node:crypto";
import type { Dirent, Stats } from "node:fs";
import {
	appendFileSync,
	chmodSync,
	chownSync,
	closeSync,
	constants,
	cpSync,
	existsSync,
	fchmodSync,
	fchownSync,
	fstatSync,
	lchownSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	readSync,
	realpathSync,
	renameSync,
	rmdirSync,
	rmSync,
	statSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { cp as copy } from "node:fs/promises";
import {
	basename,
	dirname,
	isAbsolute,
	join,
	relative,
	resolve,
	sep,
} from "node:path";
import { childDatabaseEnv } from "./childEnv.ts";
import { errmsg } from "./errmsg.ts";
import { type HeldLock, holdLock } from "./layerLeaseLock.ts";
import { removeTree } from "./projectTree.ts";
import { copyTurnHomeEntry, setupTurnHome } from "./turnHomeSetup.ts";

/**
 * Per-project turn identity for classic workers (OTTR-994,
 * docs/specs/worker-turn-uid-isolation.md): every turn drops to its project's
 * uid/gid, writes only its per-project turn home, and reads the flat shared
 * home only through the pin's links. A turn of project A can no longer read
 * /proc/<pid>/environ of a running turn of project B, and its plant surface
 * stops at its own project's home.
 *
 * Soundness rule for everything root touches here: root never creates, chowns
 * or follows a path whose parent a turn uid can mutate. The project level of
 * the turn home stays root-owned; recursive chowns pin every entry with an
 * O_PATH|O_NOFOLLOW fd and fchown the inode, so a same-uid rename or symlink
 * swap during the walk cannot redirect the chown outside the tree.
 */

/** Turn uids start above nobody (65534); the space is 2^24 names wide. */
export const TURN_UID_BASE = 65536;
export const TURN_UID_SPACE = 1 << 24;

/** Layer links retargeted into the per-project turn home: caches, not state. */
export const RETARGET_LINKS = [".cache", ".npm", ".bun", ".local"] as const;

export interface TurnIdentity {
	uid: number;
	gid: number;
}

/** Deterministic uid/gid for one project name; gid equals uid. */
export function projectTurnUid(name: string): TurnIdentity {
	const digest = createHash("sha256").update(name, "utf8").digest();
	const offset = Number(digest.readBigUInt64BE(0) % BigInt(TURN_UID_SPACE));
	const uid = TURN_UID_BASE + offset;
	return { uid, gid: uid };
}

// One uid per name for this container's lifetime; a second name on a taken uid
// shares that trust boundary until one project is renamed. The note rides the
// run's install notes so the card log shows it.
const uidOwners = new Map<number, string>();

export function uidCollisionNote(
	name: string,
	ids: TurnIdentity,
): string | null {
	const owner = uidOwners.get(ids.uid);
	if (owner === undefined) {
		uidOwners.set(ids.uid, name);
		return null;
	}
	if (owner === name) return null;
	return `turn-uid: projects ${owner} and ${name} share uid ${ids.uid}; rename one project to restore the boundary`;
}

/** True only when the daemon can drop privileges (root on Linux). */
export function isolationEnabled(): boolean {
	return typeof process.getuid === "function" && process.getuid() === 0;
}

/** Turn-home root: OTTR_TURN_HOMES or /turn-homes (the compose volume mount). */
export function turnHomesRoot(): string {
	return process.env.OTTR_TURN_HOMES || "/turn-homes";
}
/** The workspace mount root: /workspace/<project> is a project's main checkout,
 * the protected layout's (docs/specs/main-checkout-guard.md). The env override
 * keeps tests off the live roots, like OTTR_TURN_HOMES. */
export function workspaceRoot(): string {
	return process.env.OTTR_WORKSPACE_ROOT || "/workspace";
}

/** The state-data root: /data/<project> holds a project's run state. */
export function dataRoot(): string {
	return process.env.OTTR_DATA_ROOT || "/data";
}

/**
 * The production root lists, one exported place (OTTR-1631): src/worker.ts and
 * the tests read the same values.
 * - bootDataRoots: both roots, boot only. bootTurnIsolation's per-root pass
 *   respects the protected layout (closeRootProjectDirs re-roots a marked
 *   project dir to root:gid 0750 and never chowns its tree), so boot cannot
 *   hand a main checkout to a turn uid; it covers the unprotected state roots
 *   and re-roots a project dir that a crash left uid-owned.
 * - runDataRoots: /data only. The per-run close hands the WHOLE
 *   <root>/<project> tree to the uid with no marker check, so a /workspace
 *   entry here handed .git/config, .git/hooks, .git/refs and refs/heads/main
 *   to the turn for the run-prep window (OTTR-1632 measured seconds per run
 *   start), and ensureFetchStageDir then saw the foreign-owned refs.
 */
export function bootDataRoots(): string[] {
	return [workspaceRoot(), dataRoot()];
}

/** The per-run close's roots: the state-data root only (see bootDataRoots). */
export function runDataRoots(): string[] {
	return [dataRoot()];
}

/** Project names are single path segments with no field separators; anything
 * else is refused (fail closed). The colon and line breaks keep request names
 * out of the structured files root writes: passwd/group lines and the pinned
 * gitconfig (OTTR-1184). */
export function assertProjectSegment(name: string): void {
	if (
		name === "" ||
		name === "." ||
		name === ".." ||
		name.includes("/") ||
		name.includes("\\") ||
		name.includes("\0") ||
		name.includes(":") ||
		name.includes("\n") ||
		name.includes("\r")
	)
		throw new Error(`turn-uid: refusing project name ${JSON.stringify(name)}`);
}

/** The per-project turn home: a root-owned shell with one uid-owned HOME. */
export interface TurnHome {
	/** `<root>/<project>`: root-owned 0755; the uid never mutates this level. */
	root: string;
	/** The uid's writable HOME: `<root>/home`, owned by the project uid, 0700. */
	home: string;
	/** Root-owned per-project layer copies: `<root>/layers`. */
	layers: string;
	/** Root-owned provisioning target (tools, venv, PATH dirs): `<root>/ottr`. */
	provision: string;
}

/**
 * `<root>/<project>` and its fixed layout, created once. The project level and
 * the `layers` and `ottr` dirs stay root-owned, so a turn uid can never
 * create, rename or symlink-swap anything the daemon chowns or copies there;
 * only `home` is handed to the uid.
 */
export function prepareTurnHome(
	root: string,
	project: string,
	ids: TurnIdentity,
): TurnHome {
	assertProjectSegment(project);
	mkdirSync(root, { recursive: true });
	const dir = join(root, project);
	mkdirSync(dir, { recursive: true });
	chmodSync(dir, 0o755);
	const home = join(dir, "home");
	try {
		mkdirSync(home);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
	const homeFd = openPinned(home);
	try {
		if (!fstatSync(homeFd).isDirectory())
			throw new Error(`turn-uid: refusing non-directory home ${home}`);
		const pinnedHome = `/proc/self/fd/${homeFd}`;
		chownSync(pinnedHome, ids.uid, ids.gid);
		chmodSync(pinnedHome, 0o700);
	} finally {
		closeSync(homeFd);
	}
	const layers = join(dir, "layers");
	mkdirSync(layers, { recursive: true });
	chmodSync(layers, 0o755);
	const provision = join(dir, "ottr");
	mkdirSync(provision, { recursive: true });
	chmodSync(provision, 0o755);
	return { root: dir, home, layers, provision };
}

/**
 * The pinned layer dir a request env names, or null when the path is not
 * `<workerHome>/.alate/layers/<id>` after realpath (planted-pointer refuse,
 * same shape check as pinTarget in src/layers.ts). Throws when the layer
 * vanished between dispatch and /run.
 */
export function resolvePinnedLayer(
	workerHome: string,
	home: unknown,
): string | null {
	const layersRoot = join(workerHome, ".alate", "layers");
	if (typeof home !== "string" || !home.startsWith(`${layersRoot}/`))
		return null;
	// Lexical shape first, without touching the fs: `..` or a nested path is a
	// plant (the callers fall back to the unpinned home), not a vanished layer.
	if (dirname(resolve(home)) !== layersRoot) return null;
	let dir: string;
	try {
		dir = realpathSync(home);
	} catch {
		throw new Error(
			`turn-uid: agent layer ${basename(home)} vanished before the run`,
		);
	}
	// A symlink inside the layers tree may still point out of it: refuse too.
	if (dirname(dir) !== layersRoot) return null;
	return dir;
}

/** Stale window shared by the layer temp dirs and the in-use markers: a day,
 * matching the temp-dir rule and far longer than any turn on the volume. */
const LAYER_STALE_MS = 24 * 60 * 60 * 1000;

/** In-use marker beside a layer copy (`<id>.inuse`); only its mtime is read,
 * so the name is a contract between the workers on the shared volume. */
const LAYER_INUSE_SUFFIX = ".inuse";

/** The decision lock beside the copies: the marker refresh, the prune's
 * read-decide-delete and the reuse check all hold it, so a start on one
 * worker never interleaves with a deletion on the other. The same SQLite
 * POSIX lock the lease ledger uses; the kernel drops it when a holder dies. */
const LAYERS_LOCK_NAME = "in-use.lock";

/** How long a start waits for the other worker's decision section before it
 * fails closed. The sections hold only stats and rm's; only a wedged volume
 * exhausts this. */
const LAYERS_LOCK_WAIT_MS = 10_000;

/**
 * Mark one layer id in use for the stale window: the marker beside the copy
 * (`<id>.inuse`) gains one `<token> <iso>` line per live run, and its fresh
 * mtime keeps the copy's prune away while a started turn runs on it. The
 * marker lives in the root-owned layers dir, so a turn uid can neither forge
 * nor drop it. Throws when the marker cannot be written: an unprotected turn
 * must not start, because the next prune could delete its live copy
 * (OTTR-1179).
 */
function markLayerInUse(layersDir: string, id: string, token: string): void {
	appendFileSync(
		join(layersDir, id + LAYER_INUSE_SUFFIX),
		`${token} ${new Date().toISOString()}\n`,
	);
}

/** Per-run holder token for one marker line; unique across the workers. */
export function newLayerToken(): string {
	return randomBytes(8).toString("hex");
}

/**
 * The run's release of its marker line (OTTR-1179): when the child closes,
 * the line goes, and the marker file goes when no live line remains, so a
 * copy nothing runs on loses its protection at once. The mutation runs under
 * the same decision lock as the mark and the prune. Never throws: a failed
 * release keeps the marker, and the copy stays protected until the marker
 * ages out after the stale window — the same bound a dead holder's line
 * already carries.
 */
export function releaseLayerCopyUse(
	layersDir: string,
	id: string,
	token: string,
): void {
	const marker = join(layersDir, id + LAYER_INUSE_SUFFIX);
	let lock: HeldLock | null = null;
	try {
		lock = holdLock(
			join(realpathSync(layersDir), LAYERS_LOCK_NAME),
			LAYERS_LOCK_WAIT_MS,
		);
		const st = statOf(marker);
		if (st === null || !st.isFile()) return;
		const lines = readFileSync(marker, "utf8")
			.split("\n")
			.filter((line) => line !== "");
		const rest = lines.filter((line) => !line.startsWith(`${token} `));
		if (rest.length === lines.length) return; // A legacy marker names no holder: it ages out.
		if (rest.length === 0) rmSync(marker, { force: true });
		else writeFileSync(marker, `${rest.join("\n")}\n`);
	} catch {
		// The marker stays and keeps protecting the copy until it ages out.
	} finally {
		lock?.release();
	}
}

/**
 * One per-project copy of the pinned layer under `<turnHome>/layers/<id>`:
 * cp into a temp dir beside the final name, retarget the cache links, chown,
 * then one atomic rename. The parent stays root-owned, so the uid cannot
 * touch the temp or the final dir; symlinks are copied as links, so the
 * shared-state links keep pointing at the flat shared home. An existing
 * final dir is reused (a layer id is never rewritten), including the
 * concurrent-winner case where our own rename loses the race.
 *
 * Every start first takes the per-project decision lock (`in-use.lock`,
 * `lockWaitMs` budget), then marks its id in use, prunes, and checks for a
 * reusable copy inside that section, so a start on one worker can never
 * interleave with a deletion decision on the other (OTTR-1179; both workers
 * share this volume). A marker that cannot be written, or a lock that stays
 * busy, fails the start closed before anything is deleted — the same rule as
 * a lease acquisition failure. The layer cp runs outside the
 * section; its rename race stays safe on its own. The caller passes the run's
 * holder token and releases it with `releaseLayerCopyUse` when the child
 * closes, so a finished run stops protecting its copy.
 */
export function ensureLayerCopy(
	layerDir: string,
	turnHome: TurnHome,
	workerHome: string,
	ids: TurnIdentity,
	lockWaitMs: number = LAYERS_LOCK_WAIT_MS,
	token: string = newLayerToken(),
): string {
	const id = basename(layerDir);
	const final = join(turnHome.layers, id);
	let reusable = false;
	const lock = holdLock(
		join(realpathSync(turnHome.layers), LAYERS_LOCK_NAME),
		lockWaitMs,
	);
	try {
		markLayerInUse(turnHome.layers, id, token);
		pruneLayerCopies(layerDir, turnHome, workerHome, ids);
		reusable = existsSync(final);
	} finally {
		lock.release();
	}
	if (reusable) {
		setupTurnHome(final, workerHome, ids, false, turnHome.home);
		return final;
	}
	const tmp = join(
		turnHome.layers,
		`.tmp-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}`,
	);
	try {
		cpSync(layerDir, tmp, {
			recursive: true,
			filter: (source) => copyTurnHomeEntry(source, layerDir),
		});
		retargetCacheLinks(tmp, turnHome.home, workerHome);
		chownTree(tmp, ids);
		chmodSync(tmp, 0o700);
		renameSync(tmp, final);
	} catch (err) {
		// A concurrent run of the same project won the rename: both copied the
		// same immutable source, so its final dir is this run's copy too.
		const code = (err as NodeJS.ErrnoException).code;
		if ((code === "EEXIST" || code === "ENOTEMPTY") && existsSync(final)) {
			rmSync(tmp, { recursive: true, force: true });
			setupTurnHome(final, workerHome, ids, false, turnHome.home);
			return final;
		}
		try {
			rmSync(tmp, { recursive: true, force: true });
		} catch {
			// The stale sweep removes it on a later run.
		}
		throw err;
	}
	setupTurnHome(final, workerHome, ids, false, turnHome.home);
	return final;
}

/** The parts of a layer that a copy takes, relative to it. Only `.omp` and
 * `.omp/agent` hold entries that it must not take. */
function copiedLayerParts(layerDir: string, rel = ""): string[] {
	return readdirSync(join(layerDir, rel)).flatMap((name) => {
		const path = join(rel, name);
		const source = join(layerDir, path);
		if (!copyTurnHomeEntry(source, layerDir)) return [];
		const split = path === ".omp" || path === join(".omp", "agent");
		return split && lstatSync(source).isDirectory()
			? copiedLayerParts(layerDir, path)
			: [path];
	});
}

/**
 * One private copy of a pinned layer for a local board-side run
 * (docs/specs/turn-layer-integrity.md): the same entry filter as the worker's
 * per-project copy, symlinks kept as links so the shared-state links keep
 * naming the flat home, and the copy closed to the daemon uid. The caller
 * removes the copy with the run's scratch. Each check needs its own 25,000
 * entries, and cpSync stopped the server for 3 to 13 s. So GNU cp copies in a
 * child process, and Node, four times slower, on a host without it.
 */
export async function copyAgentLayer(
	layerDir: string,
	dest: string,
): Promise<string> {
	mkdirSync(dest, { mode: 0o700 });
	if (process.platform === "linux") {
		const failed = await copyWithCp(layerDir, dest);
		if (failed === null) return dest;
		console.warn(`agent layer: Node copies it, because cp failed: ${failed}`);
		removeTree(dest);
		mkdirSync(dest, { mode: 0o700 });
	}
	await copy(layerDir, dest, {
		recursive: true,
		verbatimSymlinks: true,
		filter: (source) => copyTurnHomeEntry(source, layerDir),
	});
	return dest;
}

/** Null after a complete copy, else the reason of the failure. */
async function copyWithCp(
	layerDir: string,
	dest: string,
): Promise<string | null> {
	const parts = copiedLayerParts(layerDir);
	try {
		const cp = Bun.spawn(["cp", "-a", "--parents", "--", ...parts, dest], {
			cwd: layerDir,
			env: { PATH: process.env.PATH },
			stdin: "ignore",
			stdout: "ignore",
			stderr: "pipe",
		});
		const error = (await new Response(cp.stderr).text()).trim();
		const code = await cp.exited;
		return code === 0 ? null : error || `exit ${code}`;
	} catch (err) {
		return errmsg(err);
	}
}

/**
 * Layer copy retention: temp dirs older than a day go, and a final copy goes
 * at once unless it is the current pin or its in-use marker is fresh (a
 * started turn still runs on it; OTTR-1179) — independent of the copy's age
 * and of whether alate still holds the source layer. Markers whose holders
 * are gone age out the same way. Runs inside the caller's decision lock, so
 * every read-decide-delete below is atomic across the workers and re-reads
 * the current marker state. Runtime migration preserves collisions before
 * deletion. Unsafe paths and I/O errors fail closed; removal stays best effort.
 */
function pruneLayerCopies(
	layerDir: string,
	turnHome: TurnHome,
	workerHome: string,
	ids: TurnIdentity,
): void {
	const staleCutoff = Date.now() - LAYER_STALE_MS;
	let entries: Dirent[];
	try {
		entries = readdirSync(turnHome.layers, { withFileTypes: true });
	} catch {
		return;
	}
	for (const entry of entries) {
		const path = join(turnHome.layers, entry.name);
		if (entry.name === LAYERS_LOCK_NAME) continue;
		if (entry.name.startsWith(".tmp-")) {
			try {
				const st = statOf(path);
				if (st !== null && st.mtimeMs < staleCutoff)
					rmSync(path, { recursive: true, force: true });
			} catch {
				// The rename below either happened or a later run prunes it.
			}
			continue;
		}
		if (entry.name.endsWith(LAYER_INUSE_SUFFIX)) {
			// A marker outlives its copy only for the stale window: a fresh one
			// may precede its rename or guard a copy another worker's live turn
			// runs on; an aged one names nothing and goes.
			try {
				const st = statOf(path);
				if (st !== null && st.mtimeMs < staleCutoff)
					rmSync(path, { force: true });
			} catch {
				// A later run retries.
			}
			continue;
		}
		if (entry.name === basename(layerDir)) continue;
		const markerPath = join(turnHome.layers, entry.name + LAYER_INUSE_SUFFIX);
		const marker = statOf(markerPath);
		if (marker !== null && marker.mtimeMs >= staleCutoff) continue;
		// Old copies can still hold local runtime files from before OTTR-1339.
		// Migrate only a final copy that this locked retention pass can delete.
		// Unsafe paths or I/O errors must preserve the copy and stop the new start.
		if (entry.isDirectory())
			setupTurnHome(path, workerHome, ids, false, turnHome.home);
		try {
			rmSync(path, { recursive: true, force: true });
			if (marker !== null) rmSync(markerPath, { force: true });
		} catch {
			// Best effort; the next copy for the project retries.
		}
	}
}

function statOf(path: string): Stats | null {
	try {
		return lstatSync(path);
	} catch {
		return null;
	}
}

/**
 * Inside a fresh layer copy, links into the flat shared home for the
 * per-project cache entries (`.cache`, `.npm`, `.bun`, `.local`) are pointed
 * at the turn home's writable home instead. The cache dirs themselves the
 * turn creates through those links, as its own uid: root never writes below
 * the uid-owned home. omp runtime and generated agent state stay private;
 * configuration and the shared agent.db link keep their flat targets.
 */
export function retargetCacheLinks(
	copyDir: string,
	homeDir: string,
	workerHome: string,
): void {
	for (const rel of RETARGET_LINKS) {
		const linkPath = join(copyDir, rel);
		const st = statOf(linkPath);
		if (st === null || !st.isSymbolicLink()) continue;
		let target: string;
		try {
			target = readlinkSync(linkPath);
		} catch {
			continue;
		}
		// Only absolute links into the shared home are retargeted; a relative or
		// foreign link stays as the layer shipped it.
		if (resolve(copyDir, target) !== target) continue;
		if (!target.startsWith(`${workerHome}/`)) continue;
		unlinkSync(linkPath);
		symlinkSync(join(homeDir, rel), linkPath);
	}
}

/** bun-types (and Bun's runtime constants) omit Linux's O_PATH; the value is a
 * stable Linux ABI constant (asm-generic/fcntl.h: O_PATH 010000000). A kernel
 * without it fails the opens below and the run fails closed. */
const fsConstants = constants;
const fsConstantsEx = fsConstants as typeof fsConstants & { O_PATH?: number };
const oPath =
	typeof fsConstantsEx.O_PATH === "number" ? fsConstantsEx.O_PATH : 0o10000000;
const oNoFollow = fsConstants.O_NOFOLLOW;
const oNonblock = fsConstants.O_NONBLOCK;

/** Pin a path with O_PATH|O_NOFOLLOW (the walk's root open). Exposed for the
 * rename-race test seam; the returned fd must be closed by the caller. */
export function openPinned(path: string): number {
	return openSync(path, oPath | oNoFollow);
}

/**
 * chown every entry of a tree, race-free against the tree's owning uid.
 * The root is opened once (atomic path resolution, O_NOFOLLOW on the final
 * part); every listing, open and chown below it then goes through the
 * `/proc/self/fd/N` magic link of a pinned descriptor, which the kernel
 * resolves to the exact inode the fd holds. A same-uid rename or symlink
 * swap during the walk therefore cannot redirect a chown or a descent to a
 * file outside the tree: renames cannot change what a pinned fd points at,
 * and O_NOFOLLOW refuses a symlink as the final part of each anchored child
 * path. A symlink entry is lchowned through its pinned parent (the link
 * itself, never the target) and never descended through.
 */
export function chownTree(root: string, ids: TurnIdentity): void {
	const rootFd = openPinned(root);
	try {
		// O_PATH|O_NOFOLLOW on a trailing symlink can return the link's fd: refuse
		// a symlink root before any chown (its magic link would resolve to the
		// target), and chown a plain file root without a walk.
		const rootSt = fstatSync(rootFd);
		if (rootSt.isSymbolicLink())
			throw new Error(`turn-uid: ${root} is a symlink; refusing to chown it`);
		// The pinned root inode is chowned through its magic link; chownTreeFd
		// handles everything below it.
		chownSync(`/proc/self/fd/${rootFd}`, ids.uid, ids.gid);
		if (rootSt.isDirectory()) chownTreeFd(rootFd, ids);
	} finally {
		closeSync(rootFd);
	}
}

/** chown every entry below an already-pinned directory fd, race-free by the
 * same /proc/self/fd anchoring; the pinned inode itself is the caller's (the
 * test seam for the rename race: the caller can rename the root mid-flight
 * and prove the walk follows the inode, not the path). `listDir` is the test
 * seam for a directory unlinked mid-walk; the default lists the pinned fd's
 * magic link exactly as production does. */
export function chownTreeFd(
	rootFd: number,
	ids: TurnIdentity,
	listDir: (viaDir: string) => string[] = (p) => readdirSync(p),
): void {
	// A dir fd stays open until its listing pass is done: each child path is
	// `/proc/self/fd/<parentFd>/<entry>`, so the parent must live until every
	// child is opened. Child dir fds are closed after their own pass.
	const dirs: number[] = [rootFd];
	while (dirs.length > 0) {
		const dirFd = dirs.pop();
		if (dirFd === undefined) break;
		const viaDir = `/proc/self/fd/${dirFd}`;
		let entries: string[];
		try {
			entries = listDir(viaDir);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
			// A directory unlinked mid-walk reads ENOENT on its magic link: the
			// listing is gone and with it everything below, like the child-open
			// ENOENT branch. The walk goes on; the caller's root fd stays open
			// (chownTree closes it), and only fds this walk opened close here.
			if (dirFd !== rootFd) closeSync(dirFd);
			continue;
		}
		for (const entry of entries) {
			const child = `${viaDir}/${entry}`;
			let fd: number;
			try {
				fd = openSync(child, oPath | oNoFollow);
			} catch (err) {
				if ((err as NodeJS.ErrnoException).code === "ELOOP") {
					// A symlink entry (kernel refused the no-follow open): own the
					// link itself — lchown does not follow the final part, and the
					// parent is the pinned magic link — and never descend.
					lchownSync(child, ids.uid, ids.gid);
					continue;
				}
				if ((err as NodeJS.ErrnoException).code === "ENOENT") continue; // unlinked mid-walk: nothing left to chown
				throw err;
			}
			try {
				const st = fstatSync(fd);
				// A right owner stays as it is. Each chown sets a new ctime, and git
				// then reads the whole file again: 42 s for a worktree of 2.7 GB.
				const owned = st.uid === ids.uid && st.gid === ids.gid;
				if (st.isSymbolicLink()) {
					// O_PATH|O_NOFOLLOW can return the link's fd instead of failing:
					// lchown it through the pinned parent (never the target) and do
					// not descend.
					closeSync(fd);
					if (!owned) lchownSync(child, ids.uid, ids.gid);
					continue;
				}
				// A shared inode is never chowned in place: the chown would flip its
				// every name, and the turn can link a main file it owns (an
				// interview's AGENTS.md) into its git parts, so the chown would hand
				// the main file back to the turn uid. A file with the wrong owner is
				// replaced with a fresh copy (git hard-links the objects of a local
				// clone, so this replacement is their normal hand-over); a file that
				// already has the owner stays as it is.
				if (st.isFile() && st.nlink > 1) {
					if (st.uid !== ids.uid)
						// No budget here: the copy is a turn-part repo object,
						// which the quarantine must not swallow. The bounded
						// copies are the main tree's and the owner repair's.
						replaceLinkedEntry(
							viaDir,
							entry,
							fd,
							st,
							ids.uid,
							ids,
							null,
							entry,
						);
					closeSync(fd);
					continue;
				}
				// The magic link of a non-symlink fd resolves to the pinned inode:
				// chown through it instead of any path a rename could move.
				if (!owned) chownSync(`/proc/self/fd/${fd}`, ids.uid, ids.gid);
				if (st.isDirectory()) dirs.push(fd);
				else closeSync(fd);
			} catch (err) {
				closeSync(fd);
				throw err;
			}
		}
		// The root fd belongs to the caller (chownTree closes it in its finally);
		// only the fds this walk opened itself are closed here.
		if (dirFd !== rootFd) closeSync(dirFd);
	}
}

/**
 * Per-run workspace handoff (docs/specs/main-checkout-guard.md section 1).
 * A worktree run: the run's cwd tree becomes the project uid's and goes to
 * mode 0700, so a turn of another project cannot traverse into this
 * project's checkout, and the project dir and its git dir get the protected
 * layout: the turn can commit on its card branch but cannot move the target
 * ref or write the main working tree. A main-checkout run (cwd is the
 * project dir itself) gets exactly the same protected layout, so the turn
 * has no write access to the main working tree, except the `mainFiles` of
 * the request (an interview's `AGENTS.md`): an existing one becomes the
 * uid's, an absent one makes the project dir root:gid 01770 for the run, so
 * the turn can create it but cannot rename or remove root's entries. The
 * cwd walk is skipped there: it would hand `.git` and every
 * `.worktrees/<id>` to the uid.
 *
 * Every path below the workspace root is resolved per component from a
 * pinned root fd with O_NOFOLLOW|O_DIRECTORY: a uid-owned dir would let the
 * uid rename an intermediate dir and plant a symlink whose middle part a
 * plain-path open would follow — handing the root-privileged chown another
 * project's tree. A symlink or non-dir component below the workspace root
 * fails the run instead. The git dir is derived structurally
 * (`<workspaceRoot>/<project>/.git`, the board's own layout), never from the
 * worktree's planted `.git` pointer. Any step that cannot be proven fails
 * the run.
 */
export function prepareRunWorkspace(
	cwd: string,
	ids: TurnIdentity,
	workspaceRoot: string,
	project?: string,
	opts?: { mainFiles?: readonly string[]; linkCopyBudget?: number },
): void {
	const mainFiles = opts?.mainFiles ?? [];
	for (const name of mainFiles) assertMainFileName(name);
	const rel = relative(workspaceRoot, cwd);
	if (rel === "" || isAbsolute(rel) || rel.startsWith(".."))
		throw new Error(
			`turn-uid: run cwd ${cwd} is not under the workspace root ${workspaceRoot}`,
		);
	const segments = rel.split(sep);
	const firstSegment = segments[0];
	if (
		firstSegment === undefined ||
		firstSegment === "" ||
		firstSegment === "." ||
		firstSegment === ".."
	)
		throw new Error(
			`turn-uid: run cwd ${cwd} does not name a project under ${workspaceRoot}`,
		);
	// The identity comes from the request's project; a mismatched cwd/project
	// pair would hand one project's chown to the other's uid. Hardening: the
	// board always sends the matching pair (uids hold no /run token).
	if (project !== undefined && firstSegment !== project)
		throw new Error(
			`turn-uid: run cwd ${cwd} does not belong to project ${project}`,
		);
	const mode = segments.length === 1 ? "main" : "worktree";
	// Only root can give a path to uid 0: a non-root board (development, or
	// a same-uid host) applies no layout and keeps the old handoff, where the
	// uid owns the cwd tree, the git dir and the project dir. The effective
	// uid decides, as it is the one the kernel checks for chown.
	const privileged = process.geteuid?.() === 0;
	const rootFd = openPinned(workspaceRoot);
	try {
		if (mode === "worktree" || !privileged) {
			// The cwd tree, resolved component by component below the pinned
			// root: a planted symlink or a non-dir at any level fails the run
			// before any chown happens.
			const cwdFd = pinUnder(rootFd, segments);
			try {
				ownTreeFd(cwdFd, ids);
			} finally {
				closeSync(cwdFd);
			}
		}
		// The project dir and its git dir, anchored the same way (the git dir
		// must be a real directory; a planted `.git` symlink is refused).
		const projectFd = pinUnder(rootFd, [firstSegment]);
		try {
			// Only a main-checkout run opens its mainFiles; a worktree run
			// ignores them.
			if (privileged)
				protectPinned(
					projectFd,
					ids,
					mode === "main" ? mainFiles : [],
					opts?.linkCopyBudget,
				);
			else {
				const gitFd = pinChild(projectFd, ".git");
				try {
					ownTreeFd(gitFd, ids);
				} finally {
					closeSync(gitFd);
				}
				chownSync(`/proc/self/fd/${projectFd}`, ids.uid, ids.gid);
				chmodSync(`/proc/self/fd/${projectFd}`, 0o700);
			}
		} finally {
			closeSync(projectFd);
		}
	} finally {
		closeSync(rootFd);
	}
}

/** The pinned dir and everything below it become the uid's; the dir goes to
 * 0700, so a turn of another project cannot traverse into it. */
function ownTreeFd(fd: number, ids: TurnIdentity): void {
	chownSync(`/proc/self/fd/${fd}`, ids.uid, ids.gid);
	chownTreeFd(fd, ids);
	chmodSync(`/proc/self/fd/${fd}`, 0o700);
}

/** One existing dir becomes the uid's, without a walk of its entries. The uid can own the
 * parent, so a link in the place of the dir is refused. */
export function ownDir(dir: string, ids: TurnIdentity): void {
	const fd = openPinnedDir(dir);
	try {
		chownSync(`/proc/self/fd/${fd}`, ids.uid, ids.gid);
		chmodSync(`/proc/self/fd/${fd}`, 0o700);
	} finally {
		closeSync(fd);
	}
}

/**
 * One run's ownership handover, in the order the /run handler uses it: first
 * the per-run close hands the project's state dirs under `roots` to the
 * project uid (closeProjectDir; the production roots are runDataRoots, /data
 * only), then prepareRunWorkspace applies the protected layout to the
 * checkout and hands the run cwd to the uid. One function so a test runs the
 * same two steps in the same order the daemon runs.
 */
export function prepareRunOwnership(
	roots: readonly string[],
	workspaceRoot: string,
	cwd: string,
	ids: TurnIdentity,
	project: string,
	opts?: { mainFiles?: readonly string[]; linkCopyBudget?: number },
): void {
	for (const root of roots) closeProjectDir(join(root, project), ids);
	prepareRunWorkspace(cwd, ids, workspaceRoot, project, opts);
}

/**
 * The handover for a run in the server itself, in a child bun: prepareRunWorkspace, then the session
 * dir and the close of the data dir that holds it. The walks visit each entry of both dirs (63,000
 * for ottr): on the main thread they stopped the board for up to 36 s.
 */
export async function prepareLocalRunOwnership(
	sessionDir: string,
	workspaceRoot: string,
	cwd: string,
	ids: TurnIdentity,
	project: string,
): Promise<void> {
	const args = [sessionDir, workspaceRoot, cwd, project, ids.uid, ids.gid];
	const child = Bun.spawn(
		[process.execPath, import.meta.path, ...args.map(String)],
		{
			env: childDatabaseEnv(),
			stdin: "ignore",
			stdout: "ignore",
			stderr: "pipe",
		},
	);
	const error = (await new Response(child.stderr).text()).trim();
	const code = await child.exited;
	if (code !== 0)
		throw new Error(
			error || `turn-uid: the ownership child ended with ${code}`,
		);
}

/** Names a main-checkout run may open: one plain entry of the project dir,
 * never a path, `.git`, `.worktrees` or a dot name. */
const RESERVED_MAIN_FILES: ReadonlySet<string> = new Set([
	".",
	"..",
	".git",
	".worktrees",
]);
function assertMainFileName(name: unknown): void {
	if (
		typeof name !== "string" ||
		name === "" ||
		name.includes("/") ||
		name.includes("\0") ||
		RESERVED_MAIN_FILES.has(name) ||
		Buffer.byteLength(name) > 255
	)
		throw new Error(
			`turn-uid: invalid main file name ${JSON.stringify(name)}; refusing`,
		);
}

/** Root-owned file inside `<project>/.git`: present, the main working tree
 * already carries the protected layout, so later runs walk only `.git`. A
 * turn cannot create a root-owned file, so a uid-owned marker counts as absent. */
export const MAIN_PROTECTED_MARKER = "ottr-main-protected";

/** The layout version the marker records (`layout=<n>\n`). Version 1 is the
 * first versioned marker (OTTR-1661): the builds before it wrote an empty
 * marker, and their marked checkouts never got the hard-link mode and gid
 * repair or the bounded copy, because the marker made every later run skip
 * the main-tree walk. An absent, uid-owned, empty or unparseable marker
 * reads as version 0 and causes one new full walk. */
export const MAIN_PROTECTED_MARKER_VERSION = 1;

/** The name prefix of the quarantine folders the layout walk and the owner
 * repair create in the closed `.git` (mkdtemp), and that the walk, the
 * drift check and the supervisor's quarantine scan skip or read. */
export const MAIN_QUARANTINE_PREFIX = "ottr-quar-";

/** One path whose owner differs from the one the current layout requires. */
export type LayoutDrift = { path: string; uid: number; want: number };

/**
 * The protected layout's roles (docs/specs/main-checkout-guard.md section 1):
 * a server part is root-owned without group or other write; a turn part is
 * the project uid's, recursively; a sticky dir (1770, root:gid) lets a turn
 * add an entry but not move or remove one it does not own; a closed dir
 * (0750, root:gid) is only traversable.
 */
export type LayoutRole = "server" | "turn" | "sticky" | "closed";

const TURN_PARTS = [
	".git/objects",
	".git/worktrees",
	".git/lfs",
	".git/rr-cache",
	".git/refs/heads/ott",
	".git/logs/refs/heads/ott",
	".git/refs/remotes",
	".git/logs/refs/remotes",
	// A local-only ignore list a turn may extend (`AGENTS.md`, for example).
	".git/info/exclude",
	// The run cwds; protectPinned never walks below `.worktrees`.
	".worktrees",
] as const;
const STICKY_DIRS: ReadonlySet<string> = new Set([
	".git/refs",
	".git/logs",
	".git/logs/refs",
	// The worktree admin entries (release-admin-entry-seal spec): the turn adds
	// and removes its own card entries here, but the sticky bit denies a rename
	// or removal of a root-owned entry, so the release command's scratch entry
	// (reserved prefix below) stays the server's for the whole run.
	".git/worktrees",
]);
const CLOSED_DIRS: ReadonlySet<string> = new Set([
	"",
	// OTTR-1400: the git dir stays closed. A writable .git would let a turn
	// plant Git control files (commondir redirects server git and the sealed
	// git stub, shallow grafts reachability, index replaces the server's
	// index) — an enumeration of the honored names can never be complete, so
	// the class is closed by permission. The commit helper needs no write
	// here at all: unpackPackedRefs removes the packed-refs file, the
	// legacy dir and a stale packed-refs.lock (OTTR-1465), so gix's packed
	// transaction has nothing to acquire (send-back 4).
	".git",
	".worktrees",
	".git/refs/heads",
	".git/logs/refs/heads",
]);
/** Turn dirs the daemon creates when absent (below `.git`), so a turn never
 * needs to create one in a dir it cannot write. */
const CREATED_TURN_DIRS = [
	["refs", "heads", "ott"],
	["refs", "remotes"],
	["logs", "refs", "heads", "ott"],
	["logs", "refs", "remotes"],
] as const;
/** Project-dir entries the main working-tree walk leaves to their own rules. */
const MAIN_TREE_SKIP: ReadonlySet<string> = new Set([".git", ".worktrees"]);
/** The legacy dir and the legacy symlink target unpackPackedRefs removes
 * (OTTR-1365's relocated packed-refs); nothing by these names is created. */
const PACKED_DIR = "ottr-packed";
const PACKED_TARGET = `${PACKED_DIR}/packed-refs`;

/** A gitdir lock older than this is a leftover: a live transaction holds a
 * lock for the duration of one command, never for minutes. The same rule
 * as the supervisor's LOCK_MIN_AGE_MS (src/mainCheckout.ts). */
export const STALE_LOCK_MIN_AGE_MS = 2 * 60_000;

/**
 * The admin-entry name prefix of the release and post-release command's scratch
 * worktrees (`docs/specs/release-admin-entry-seal.md`): entries named like this
 * under `.git/worktrees` are a server role — root-owned, group and other write
 * stripped — so a work turn can neither rewrite their `commondir` nor move the
 * entry while a release command runs. The commands sweep stale entries with
 * this prefix before they create their own.
 */
export const RELEASE_SCRATCH_PREFIX = "ottr-rel-";

/** The layout role of a path relative to the project dir (`/`-separated,
 * "" is the project dir itself). */
export function layoutRole(rel: string): LayoutRole {
	if (CLOSED_DIRS.has(rel)) return "closed";
	if (STICKY_DIRS.has(rel)) return "sticky";
	if (rel.startsWith(".git/worktrees/")) {
		const entry = rel.slice(".git/worktrees/".length).split("/")[0] ?? "";
		if (entry.startsWith(RELEASE_SCRATCH_PREFIX)) return "server";
	}
	for (const part of TURN_PARTS)
		if (rel === part || rel.startsWith(`${part}/`)) return "turn";
	return "server";
}

/** Root only. Applies the protected layout of a worktree run to `projectDir`. */
export function protectMainCheckout(
	projectDir: string,
	ids: TurnIdentity,
	linkCopyBudget?: number,
): void {
	const projectFd = openPinnedDir(projectDir);
	try {
		protectPinned(projectFd, ids, [], linkCopyBudget);
	} finally {
		closeSync(projectFd);
	}
}

/** openPinned that refuses anything but a real directory. */
function openPinnedDir(dir: string): number {
	const fd = openPinned(dir);
	if (!fstatSync(fd).isDirectory()) {
		closeSync(fd);
		throw new Error(`turn-uid: ${dir} is not a directory; refusing`);
	}
	return fd;
}

/**
 * The protected layout: `.git` and `.worktrees` get their roles, the project
 * dir is closed (0750), and, once per marker, the walk takes the main
 * working tree to root. `mainFiles` (a main-checkout run only) then opens
 * those top-level names to the turn: see openMainFiles.
 */
function protectPinned(
	projectFd: number,
	ids: TurnIdentity,
	mainFiles: readonly string[],
	linkCopyBudget: number = MAIN_LINK_COPY_BUDGET,
): void {
	// Top-down: each dir is closed before its entries are walked, so a running
	// turn of the same uid cannot rename an entry of a dir the walk passed.
	closeDirFd(projectFd, layoutRole(""), ids);
	const gitFd = pinChild(projectFd, ".git");
	// One counter for the whole run start: the `.git` walk and the main-tree
	// walk share it, and the quarantine folder lands in the closed `.git`.
	const budget: LinkCopyBudget = {
		remaining: linkCopyBudget,
		gitAnchor: `/proc/self/fd/${gitFd}`,
		quarDir: null,
	};
	try {
		closeDirFd(gitFd, layoutRole(".git"), ids);
		// Read before the `.git` walk: the walk makes any marker root-owned.
		// A marker older than this build's layout version (the builds before
		// OTTR-1661 wrote an empty one) makes this run walk the main tree
		// again, so their marked checkouts get the mode and gid repair and
		// the bounded copy too.
		const marked = markerLayoutVersion(gitFd);
		ensureTurnDirs(gitFd);
		unpackPackedRefs(gitFd);
		ensureNoAutoPackRefs(gitFd);
		ensureExclude(gitFd, ids);
		layoutTree(gitFd, ".git", ids, new Set(), budget);
		const worktreesFd = pinChildIfPresent(projectFd, ".worktrees");
		if (worktreesFd !== null) {
			try {
				closeDirFd(worktreesFd, layoutRole(".worktrees"), ids);
			} finally {
				closeSync(worktreesFd);
			}
		}
		if (marked < MAIN_PROTECTED_MARKER_VERSION) {
			layoutTree(projectFd, "", ids, MAIN_TREE_SKIP, budget);
			removeMarker(gitFd);
			createExclusive(
				`/proc/self/fd/${gitFd}/${MAIN_PROTECTED_MARKER}`,
				`layout=${MAIN_PROTECTED_MARKER_VERSION}\n`,
			);
		}
		if (mainFiles.length > 0) {
			// The marker goes before any name opens: a run that fails midway
			// still makes the next worktree run walk the working tree back to
			// root, the file this run's turn wrote included.
			removeMarker(gitFd);
			openMainFiles(projectFd, mainFiles, ids);
		}
	} finally {
		closeSync(gitFd);
	}
}

/**
 * Writes the no-ref-packing defaults into the root-owned `config` once
 * (OTTR-1400): `gc.packRefs = false` keeps a turn's `git gc`/`gc --auto`
 * from starting `git pack-refs`, and the `maintenance.pack-refs` keys keep
 * `git maintenance --auto` (a ref update can trigger it) from the same
 * attempt — in the unpacked repo that attempt dies on the closed `.git`'s
 * `packed-refs.lock` and kills the command. Server git paths never pack
 * refs. A config that already names a written key stays as it is.
 */
export function ensureNoAutoPackRefs(gitFd: number): void {
	const via = `/proc/self/fd/${gitFd}/config`;
	let fd: number;
	try {
		// O_NOFOLLOW: a planted config symlink fails the run, like any other
		// planted entry; the read and the append go through the pinned fd.
		fd = openSync(via, fsConstants.O_RDWR | oNoFollow);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
		// Git reads an absent config as empty; write the section root-owned.
		createExclusive(
			via,
			'[gc]\n\tpackRefs = false\n[maintenance "pack-refs"]\n\tenabled = false\n\tauto = false\n',
		);
		return;
	}
	try {
		const text = readFileSync(fd, "utf8");
		if (/^\s*packrefs\s*=/im.test(text)) return;
		// A repeated [gc] section is valid config: git merges it, and the
		// last value wins. The key check above keeps this idempotent.
		const sep = text === "" ? "" : text.endsWith("\n") ? "" : "\n";
		appendFileSync(
			fd,
			`${sep}[gc]\n\tpackRefs = false\n[maintenance "pack-refs"]\n\tenabled = false\n\tauto = false\n`,
		);
	} finally {
		closeSync(fd);
	}
}

/**
 * Opens each top-level name of a main-checkout run to the turn. An existing
 * regular file becomes the uid's (anchored, never followed; a hard-linked one
 * is refused, as its other names would change owner too). An absent name
 * makes the project dir root:gid 01770 for the run: the turn can create it,
 * but the sticky bit denies a rename or removal of root's entries (`.git`).
 * A symlink, a dir or another type at the name fails the run.
 */
function openMainFiles(
	projectFd: number,
	mainFiles: readonly string[],
	ids: TurnIdentity,
): void {
	// Always sticky for a listed file: a tool that saves through a temp file
	// plus a rename needs to create the temp name and replace the uid-owned
	// file; sticky still denies the uid a rename or removal of root's entries.
	for (const name of mainFiles) {
		let fd: number;
		try {
			fd = openSync(`/proc/self/fd/${projectFd}/${name}`, oPath | oNoFollow);
		} catch (err) {
			const code = (err as NodeJS.ErrnoException).code;
			if (code === "ENOENT") continue;
			if (code === "ELOOP")
				throw new Error(`turn-uid: refusing planted symlink ${name}`);
			throw err;
		}
		try {
			const st = fstatSync(fd);
			if (!st.isFile() || st.nlink !== 1)
				throw new Error(
					`turn-uid: refusing main file ${name}: not a plain regular file`,
				);
			chownSync(`/proc/self/fd/${fd}`, ids.uid, ids.gid);
		} finally {
			closeSync(fd);
		}
	}
	if (mainFiles.length > 0) closeDirFd(projectFd, "sticky", ids);
}

/** Owner root:gid and the fixed mode of a closed or sticky dir. A correct
 * entry is left alone: a repeated chown or chmod of a correct entry would
 * bump its ctime at every run start (OTTR-1631), and the spec's walks are
 * once per marker. */
function closeDirFd(fd: number, role: LayoutRole, ids: TurnIdentity): void {
	const st = fstatSync(fd);
	const mode = role === "sticky" ? 0o1770 : 0o750;
	if (st.uid === 0 && st.gid === ids.gid && (st.mode & 0o7777) === mode) return;
	chownSync(`/proc/self/fd/${fd}`, 0, ids.gid);
	chmodSync(`/proc/self/fd/${fd}`, mode);
}

/** The layout version a marker's content records; 0 for anything this build
 * did not write exactly (`layout=<n>\n`), so an old build's empty marker,
 * garbage and a sneakily embedded version all read as 0 and cause one new
 * full walk instead of skipping it. */
export function mainProtectedMarkerVersion(text: string): number {
	const m = /^layout=(\d+)\n$/.exec(text);
	return m === null ? 0 : Number(m[1]);
}

/** The layout version the marker in the pinned git dir records: 0 when the
 * marker is absent, a turn-created (uid-owned) file, or content this build
 * did not write — every one of those makes the run walk the main tree
 * again and write a fresh versioned marker. */
function markerLayoutVersion(gitFd: number): number {
	let fd: number;
	try {
		// O_RDONLY so the content is readable (an O_PATH fd refuses reads),
		// O_NONBLOCK so a FIFO at the name cannot hold the run start, and
		// O_NOFOLLOW against a planted link. The .git dir is closed for the
		// turn, so the name is root's to begin with.
		fd = openSync(
			`/proc/self/fd/${gitFd}/${MAIN_PROTECTED_MARKER}`,
			fsConstants.O_RDONLY | oNoFollow | oNonblock,
		);
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ELOOP") return 0;
		throw err;
	}
	try {
		const st = fstatSync(fd);
		if (!st.isFile() || st.uid !== 0) return 0;
		return mainProtectedMarkerVersion(readFileSync(fd, "utf8"));
	} finally {
		closeSync(fd);
	}
}

function removeMarker(gitFd: number): void {
	try {
		unlinkSync(`/proc/self/fd/${gitFd}/${MAIN_PROTECTED_MARKER}`);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
	}
}

/** Create a new 0644 file, root-owned or `owner`'s; O_EXCL|O_NOFOLLOW never
 * opens a planted entry. Throws EEXIST when the name is taken. */
function createExclusive(
	path: string,
	content: string,
	owner?: TurnIdentity,
): void {
	const fd = openSync(
		path,
		fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | oNoFollow,
		0o644,
	);
	try {
		writeFileSync(fd, content);
		fchmodSync(fd, 0o644);
		if (owner !== undefined) fchownSync(fd, owner.uid, owner.gid);
	} finally {
		closeSync(fd);
	}
}

/** An empty uid-owned `info/exclude` when absent (with a server `info` dir
 * when that is absent too): the turn cannot create it in the closed dir. */
function ensureExclude(gitFd: number, ids: TurnIdentity): void {
	let infoFd = pinChildIfPresent(gitFd, "info");
	if (infoFd === null) {
		try {
			mkdirSync(`/proc/self/fd/${gitFd}/info`, 0o755);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
		}
		infoFd = pinChild(gitFd, "info");
	}
	try {
		createExclusive(`/proc/self/fd/${infoFd}/exclude`, "", ids);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
	} finally {
		closeSync(infoFd);
	}
}

function ensureTurnDirs(gitFd: number): void {
	for (const segments of CREATED_TURN_DIRS) {
		let fd = gitFd;
		try {
			for (const name of segments) {
				let child = pinChildIfPresent(fd, name);
				if (child === null) {
					try {
						mkdirSync(`/proc/self/fd/${fd}/${name}`, 0o700);
					} catch (err) {
						if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
					}
					child = pinChild(fd, name);
				}
				if (fd !== gitFd) closeSync(fd);
				fd = child;
			}
		} finally {
			if (fd !== gitFd) closeSync(fd);
		}
	}
}

/**
 * Unpacks the packed refs into loose refs and removes the packed-refs file
 * and the whole `ottr-packed` dir (OTTR-1400 send-back 4, operator
 * direction: no packed-refs file and no packed-refs symlink at all), and a
 * stale `.git/packed-refs.lock` (OTTR-1465). gix-ref 0.65.0 opens its
 * packed block when the store's packed-refs mode takes updates or when
 * either name exists as a file (`prepare.rs`, the
 * `maybe_updates_for_packed_refs.is_some() || packed_refs_path().is_file()
 * || packed_refs_lock_path().is_file()` condition), and the packed
 * transaction acquires `.git/packed-refs.lock` in the closed `.git` — the
 * file fails the lock create with EACCES, a leftover lock fails the
 * acquire with EEXIST, both surface as "The lock for the packed-ref file
 * could not be obtained". With both names absent the commit helper needs
 * no write in the closed `.git` (measured). Git updates take only the
 * loose ref's lock; git's prophetic `.git/packed-refs.lock` create fails
 * with EACCES and is reported on stderr without failing the command
 * (measured: cherry-pick, merge and commit exit 0). Ref *deletions* take
 * the packed lock and fail loudly in the closed `.git` (measured: branch
 * -d, tag -d, fetch --prune with a needed prune) — that is the direction's
 * one flow cost; server-side deletions run as root and are unaffected.
 * Loose refs are written before the packed file goes away, so no ref is
 * ever missing; an existing loose ref wins. Every packed ref name is
 * validated before anything is written: a planted packed-refs (the
 * turn-controlled file the send-back reproduced) must not move writes
 * outside `.git` through `..` segments or into lock-file or control-file
 * names — a bad name fails the run with nothing written. A planted link
 * with a foreign target, or a non-dir `ottr-packed`, fails the run.
 */
export function unpackPackedRefs(gitFd: number): void {
	const via = `/proc/self/fd/${gitFd}`;
	const link = `${via}/packed-refs`;
	const linkSt = lstatIfPresent(link);
	if (linkSt?.isSymbolicLink()) {
		if (readlinkSync(link) !== PACKED_TARGET)
			throw new Error("turn-uid: refusing planted packed-refs symlink");
	}
	// The legacy OTTR-1365 dir, anchored: pinChildIfPresent refuses a
	// symlink or any non-dir at the name. The send-back 3 escape (the old
	// code lstat'd the legacy target through a planted symlink, unpacked an
	// attacker file, and unlinked that file outside the project) is closed
	// by never re-resolving a path below the git dir: the legacy packed
	// file is read and unlinked through pinned fds, and the dir's remaining
	// children (a turn could have planted junk here in the old sticky
	// layout, symlinks included) are unlinked through the pinned fd too.
	const dirFd = pinChildIfPresent(gitFd, PACKED_DIR);
	if (dirFd !== null) {
		try {
			const dirVia = `/proc/self/fd/${dirFd}`;
			const legacyPath = `${dirVia}/packed-refs`;
			const legacySt = lstatIfPresent(legacyPath);
			if (legacySt !== null) {
				if (!legacySt.isFile())
					throw new Error("turn-uid: refusing planted packed refs");
				const legacyFd = openSync(legacyPath, fsConstants.O_RDONLY | oNoFollow);
				try {
					unpackPackedFile(gitFd, legacyFd);
				} finally {
					closeSync(legacyFd);
				}
				// Anchored unlink of the real file inside the pinned dir.
				unlinkSync(legacyPath);
			}
			removeDirChildrenAnchored(dirFd, 0);
			// rmdir does not traverse the proc magic link: resolve the dir's
			// real path and confirm the fd still points at that exact inode
			// (a swap fails the run) before removing it by name.
			const realPath = readlinkSync(dirVia);
			const viaSt = fstatSync(dirFd);
			const realSt = statSync(realPath);
			if (realSt.ino !== viaSt.ino || realSt.dev !== viaSt.dev)
				throw new Error(
					"turn-uid: refusing planted ottr-packed (the dir moved)",
				);
			rmdirSync(realPath);
		} finally {
			closeSync(dirFd);
		}
	}
	if (linkSt !== null && linkSt.isFile()) {
		const fd = openSync(link, fsConstants.O_RDONLY | oNoFollow);
		try {
			unpackPackedFile(gitFd, fd);
		} finally {
			closeSync(fd);
		}
		unlinkSync(link);
	}
	// The validated legacy symlink dangles once its target (the file in
	// ottr-packed, removed above) is gone; unlink it too, so no packed-refs
	// name of any kind is left behind for the supervisor's finding to keep
	// reporting.
	if (lstatIfPresent(link)?.isSymbolicLink()) unlinkSync(link);
	// The lock name (OTTR-1465): a stale `.git/packed-refs.lock` — a helper
	// killed mid-commit leaves its own, a root git can write one into the
	// closed dir — makes gix acquire that lock for every later transaction,
	// and the acquire fails with EEXIST ("The lock for the packed-ref file
	// could not be obtained"), so every helper commit fails until it goes.
	// Remove a regular file old enough to be stale; a younger one may
	// belong to a live transaction and stays. A symlink or any other
	// non-regular entry at the name is never removed here — the
	// supervisor's quarantine names it (removeStaleLock refuses it too).
	const lock = `${via}/packed-refs.lock`;
	const lockSt = lstatIfPresent(lock);
	if (
		lockSt !== null &&
		lockSt.isFile() &&
		Date.now() - lockSt.mtimeMs >= STALE_LOCK_MIN_AGE_MS
	)
		unlinkSync(lock);
}

/** Removes every child of the pinned dir, each anchored by its own
 * O_NOFOLLOW open: a symlink child is unlinked as a link, never followed;
 * a child dir is emptied recursively (bounded depth). The dir itself is
 * removed by the caller with rmdir. */
function removeDirChildrenAnchored(dirFd: number, depth: number): void {
	if (depth > 8)
		throw new Error("turn-uid: refusing planted nested dirs in ottr-packed");
	const dirVia = `/proc/self/fd/${dirFd}`;
	for (const name of readdirSync(dirVia)) {
		const childPath = `${dirVia}/${name}`;
		// lstat decides the type without opening: a planted FIFO or other
		// special file would block a plain O_RDONLY open forever (a real
		// second uid froze the worker this way). Nothing here is ever
		// opened before its type is known.
		const st = lstatSync(childPath);
		if (st.isSymbolicLink() || !st.isDirectory()) {
			// A symlink child is unlinked as a link; a FIFO, socket or
			// device is unlinked without ever being opened.
			unlinkSync(childPath);
			continue;
		}
		const subFd = openSync(
			childPath,
			fsConstants.O_RDONLY | oNoFollow | fsConstants.O_DIRECTORY,
		);
		try {
			removeDirChildrenAnchored(subFd, depth + 1);
		} finally {
			closeSync(subFd);
		}
		rmdirSync(childPath);
	}
}

/** Anchored read of one packed-refs file by fd (the callers open with
 * O_NOFOLLOW, so a swapped-in symlink fails the run). Every ref name is
 * validated before anything is written, so a planted file with a traversal
 * or lock-file name writes nothing. */
function unpackPackedFile(gitFd: number, fd: number): void {
	if (!fstatSync(fd).isFile())
		throw new Error("turn-uid: refusing planted packed refs");
	const entries: [string, string][] = [];
	for (const line of readFileSync(fd, "utf8").split("\n")) {
		if (line === "" || line.startsWith("#") || line.startsWith("^")) continue;
		const at = line.indexOf(" ");
		if (at <= 0) continue;
		const sha = line.slice(0, at);
		const ref = line.slice(at + 1).trim();
		if (!/^[0-9a-f]{40,256}$/.test(sha) || !ref.startsWith("refs/")) continue;
		const segments = ref.split("/");
		if (
			segments.some(
				(s) =>
					s === "" ||
					s === "." ||
					s === ".." ||
					s === "@" ||
					s.endsWith(".lock") ||
					s.includes("\\"),
			)
		)
			throw new Error(
				`turn-uid: refusing packed ref name ${JSON.stringify(ref)}`,
			);
		entries.push([ref, sha]);
	}
	for (const [ref, sha] of entries) writeLooseRef(gitFd, ref, sha);
}

/** One loose ref under the pinned git dir: the dir chain is created when
 * missing (0o777; the layout walk applies the roles right after) and an
 * existing loose ref wins over the packed value. */
function writeLooseRef(gitFd: number, ref: string, sha: string): void {
	const segments = ref.split("/");
	let fd = gitFd;
	try {
		for (const name of segments.slice(0, -1)) {
			const next = pinChildIfPresent(fd, name);
			if (next === null) {
				try {
					mkdirSync(`/proc/self/fd/${fd}/${name}`, 0o777);
				} catch (err) {
					if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
				}
				// Close the parent before reattaching the fd: a deep ref
				// chain would otherwise leak one descriptor per level.
				const created = pinChild(fd, name);
				if (fd !== gitFd) closeSync(fd);
				fd = created;
			} else {
				if (fd !== gitFd) closeSync(fd);
				fd = next;
			}
		}
		try {
			createExclusive(`/proc/self/fd/${fd}/${segments.at(-1)}`, `${sha}\n`);
		} catch (err) {
			// An existing loose ref shadows the packed value: keep it.
			if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
		}
	} finally {
		if (fd !== gitFd) closeSync(fd);
	}
}

/** lstat that returns null only for an absent entry. */
function lstatIfPresent(path: string): Stats | null {
	try {
		return lstatSync(path);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw err;
	}
}

/**
 * Apply the layout roles to every entry below a pinned dir whose path
 * relative to the project dir is `rootRel`, with chownTreeFd's anchoring:
 * each child is opened O_PATH|O_NOFOLLOW through its pinned parent's magic
 * link, a symlink entry is lchowned and never descended, and a closed or
 * sticky path that is not a real directory fails the run. A turn part is
 * handed to chownTreeFd whole. A server entry loses group and other write
 * and the setuid and setgid bits, so a uid-planted setuid file never becomes
 * a root one.
 */
function layoutTree(
	rootFd: number,
	rootRel: string,
	ids: TurnIdentity,
	skip: ReadonlySet<string>,
	budget: LinkCopyBudget,
): void {
	const dirs: { fd: number; rel: string }[] = [{ fd: rootFd, rel: rootRel }];
	try {
		for (let dir = dirs.pop(); dir !== undefined; dir = dirs.pop()) {
			const viaDir = `/proc/self/fd/${dir.fd}`;
			try {
				for (const entry of readdirSync(viaDir)) {
					const rel = dir.rel === "" ? entry : `${dir.rel}/${entry}`;
					if (skip.has(rel) || isGitLock(rel)) continue;
					const sub = layoutEntry(viaDir, entry, rel, ids, budget);
					if (sub !== null) dirs.push({ fd: sub, rel });
				}
			} finally {
				if (dir.fd !== rootFd) closeSync(dir.fd);
			}
		}
	} finally {
		for (const dir of dirs) if (dir.fd !== rootFd) closeSync(dir.fd);
	}
}

/**
 * A git lock file below `.git` (`packed-refs.lock`, `refs/stash.lock`, ...):
 * the layout walk and the drift check leave it as it is. A lock in flight
 * belongs to a live git: a chown to root would make the lock of a turn's
 * git one the turn cannot rename or unlink in a sticky dir, and a chown of
 * root's lock to the uid would let the turn rename it over a server file.
 * Working-tree files such as `bun.lock` are not git locks.
 */
function isGitLock(rel: string): boolean {
	return rel.startsWith(".git/") && rel.endsWith(".lock");
}

/** The byte budget one layout walk or owner repair may spend streaming copies
 * of multi-linked files the project's turn uid owns
 * (docs/specs/main-checkout-guard.md). The turn uid can plant a sparse file
 * of any size, or many links to one large file, through its opened main files
 * and the sticky project dir, so an unbounded streamed copy would fill the
 * disk of all projects at the next run start. */
export const MAIN_LINK_COPY_BUDGET = 1024 * 1024 * 1024;

/** One walk's or repair's shared copy budget and its quarantine folder. The
 * walk streams the copy while the bytes it streams stay within the budget:
 * the size check refuses the files that are already above the remaining
 * budget, and the copy loop compares every chunk with only what is still
 * left and quarantines an entry whose source grows past it while the copy
 * runs (OTTR-1661). Each refusal renames the entry into the quarantine
 * folder in the closed `.git`, so the run neither fails nor fills the disk
 * and the turn uid keeps no writable main file. Files the turn cannot grow
 * (turnCanGrowLink) are not counted: a turn cannot change their bytes, and
 * a turn-part copy (a null budget) is a repo object the quarantine must not
 * swallow. */
export type LinkCopyBudget = {
	remaining: number;
	/** The pinned `.git` dir's magic link (walk) or the `.git` path (repair). */
	gitAnchor: string;
	quarDir: string | null;
};

/** Moves the entry into the walk's quarantine folder and names the move in
 * the log, in the quarantine lines' shape. The rename is atomic and keeps
 * the inode, so a sparse plant stays sparse and the disk use does not grow. */
function quarantineLinkCopy(
	budget: LinkCopyBudget,
	viaDir: string,
	entry: string,
	rel: string,
): void {
	if (budget.quarDir === null)
		budget.quarDir = mkdtempSync(
			`${budget.gitAnchor}/${MAIN_QUARANTINE_PREFIX}`,
		);
	const dirs = rel.split("/");
	const name = dirs.pop();
	if (name === undefined)
		throw new Error("turn-uid: empty path for the quarantine; refusing");
	if (dirs.length > 0)
		mkdirSync(join(budget.quarDir, ...dirs), { recursive: true });
	renameSync(`${viaDir}/${entry}`, join(budget.quarDir, ...dirs, name));
	console.warn(
		`turn-uid: quarantined 1 main file(s) to ${basename(budget.quarDir)}: ${rel} — above the remaining link-copy budget`,
	);
}

/** A linked file that a walk moved to quarantine. It keeps its owner while the turn's
 * other name exists: a chown would flip that name too, and a copy would spend the budget
 * again. The root-only quarantine folder already closes it. */
function isQuarantinedLink(rel: string, st: Stats): boolean {
	return (
		rel.startsWith(`.git/${MAIN_QUARANTINE_PREFIX}`) &&
		st.isFile() &&
		st.nlink > 1
	);
}
/** Whether the holder of the linked inode's other name can grow the source
 * while a copy of it runs: the turn uid owns it, or group or others may
 * write it (a root-owned 0666 link, for example). Such a file counts
 * against the copy budget; a file root owns without a writable bit for the
 * turn does not, because the turn cannot change its bytes. */
function turnCanGrowLink(st: Stats, ids: TurnIdentity): boolean {
	return st.uid === ids.uid || (st.mode & 0o022) !== 0;
}

/** Replace a multi-linked regular file with a fresh single-linked copy in the
 * same pinned dir: the content streams to a new inode owned by `wantUid` and
 * the old inode stays with its other names. The temp file is created and
 * renamed through the pinned parent's magic link, so no path lookup can be
 * redirected. The mode survives, with the server strip (`0o1755`) when the
 * copy goes to root. The copy streams between the pinned fds: a linked pack
 * can be gigabytes. A turn can neither reach nor rename the temp in a dir it
 * cannot write; in a turn part the temp and the target are both the turn's
 * already, so a mid-repair swap changes no privilege. A budget bounds the
 * streamed copy for the sources the turn uid owns (exported for the
 * mid-copy growth test; a null budget copies a turn part unbounded). */
export function replaceLinkedEntry(
	viaDir: string,
	entry: string,
	fd: number,
	st: Stats,
	wantUid: number,
	ids: TurnIdentity,
	budget: LinkCopyBudget | null,
	rel: string,
	/** Test seam: runs after each chunk lands, so the mid-copy growth test
	 * appends to the source and proves the budget counts the streamed
	 * bytes, not the size the walk stat'ed. */
	grow: () => void = () => {},
): void {
	const mode = wantUid === 0 ? st.mode & 0o1755 : st.mode & 0o7777;
	const src = openSync(`/proc/self/fd/${fd}`, fsConstants.O_RDONLY);
	let temp: string | null = null;
	let wfd = -1;
	try {
		for (let n = 0; n <= 100 && temp === null; n++) {
			const name = `${viaDir}/.ott-repl-${process.pid}-${n}`;
			try {
				wfd = openSync(
					name,
					fsConstants.O_WRONLY |
						fsConstants.O_CREAT |
						fsConstants.O_EXCL |
						oNoFollow,
					mode,
				);
				temp = name;
			} catch (err) {
				if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
			}
		}
		if (temp === null || wfd < 0)
			throw new Error(`turn-uid: no free temp name for ${entry}; refusing`);
		const chunk = Buffer.allocUnsafe(256 * 1024);
		for (;;) {
			const read = readSync(src, chunk, 0, chunk.length, null);
			if (read === 0) break;
			if (budget !== null && turnCanGrowLink(st, ids)) {
				// The holder of the inode's other name can grow the source
				// while the copy runs, so the budget counts the bytes the
				// copy streams, not the size the walk stat'ed. A chunk the
				// remaining budget cannot take unlinks the temp and moves the
				// entry whole into the quarantine, like a file that was
				// already above the budget at the size check.
				if (read > budget.remaining) {
					closeSync(wfd);
					wfd = -1;
					unlinkSync(temp);
					temp = null;
					quarantineLinkCopy(budget, viaDir, entry, rel);
					return;
				}
				budget.remaining -= read;
			}
			let off = 0;
			while (off < read) off += writeSync(wfd, chunk, off, read - off);
			grow();
		}
		fchmodSync(wfd, mode);
		fchownSync(wfd, wantUid, ids.gid);
		closeSync(wfd);
		wfd = -1;
		renameSync(temp, `${viaDir}/${entry}`);
	} catch (err) {
		if (wfd >= 0) {
			try {
				closeSync(wfd);
			} catch {
				// the close error must not mask the real failure
			}
		}
		if (temp !== null) {
			// The temp is ours; clean it up and name the real failure.
			try {
				unlinkSync(temp);
			} catch {
				// cleanup only
			}
		}
		throw err;
	} finally {
		closeSync(src);
	}
}

/** The turn-part listing without the board's own index.lock files. A killed board leaves
 * one behind, and openGitStub removes it by its owner. A chown here would make it the
 * turn's, so nothing could remove it any more. */
function listWithoutBoardLocks(viaDir: string): string[] {
	return readdirSync(viaDir).filter(
		(e) => e !== "index.lock" || statOf(join(viaDir, e))?.uid !== 0,
	);
}

/** One entry of layoutTree; returns the pinned fd of a dir to descend into. */
function layoutEntry(
	viaDir: string,
	entry: string,
	rel: string,
	ids: TurnIdentity,
	budget: LinkCopyBudget,
): number | null {
	const child = `${viaDir}/${entry}`;
	const role = layoutRole(rel);
	const owner = role === "turn" ? ids.uid : 0;
	let fd: number;
	try {
		fd = openSync(child, oPath | oNoFollow);
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code === "ENOENT") return null;
		if (code !== "ELOOP") throw err;
		layoutLink(child, rel, role, owner, ids);
		return null;
	}
	// The fd goes to the caller only for a dir to descend into; every other
	// path, a throw included, closes it here exactly once.
	let descend = false;
	try {
		const st = fstatSync(fd);
		if (st.isSymbolicLink()) {
			layoutLink(child, rel, role, owner, ids);
			return null;
		}
		const via = `/proc/self/fd/${fd}`;
		if (role === "turn") {
			// A shared inode is never chowned in place (see chownTreeFd): the
			// wrong-owner one is replaced, the right-owner one stays as it is.
			if (st.isFile() && st.nlink > 1) {
				if (st.uid !== ids.uid)
					// No budget here: the copy is a turn-part repo object, which
					// the quarantine must not swallow. The bounded copies are
					// the main tree's and the owner repair's.
					replaceLinkedEntry(viaDir, entry, fd, st, ids.uid, ids, null, rel);
			} else if (st.uid !== ids.uid || st.gid !== ids.gid) {
				// OTTR-1631: an entry that already carries the layout's owner
				// keeps its ctime — a chown of a correct entry would dirty every
				// run start.
				chownSync(via, ids.uid, ids.gid);
			}
			if (st.isDirectory()) chownTreeFd(fd, ids, listWithoutBoardLocks);
			return null;
		}
		if (role !== "server") {
			if (!st.isDirectory())
				throw new Error(
					`turn-uid: refusing planted non-directory ${rel} in the main checkout`,
				);
			closeDirFd(fd, role, ids);
		} else {
			// The main working tree returns to root: a multi-linked file whose
			// owner, gid or mode is not the server's (an interview link the turn
			// made, a package manager's big links, a root file that is still
			// group or other writable) is replaced with a fresh root-owned copy,
			// so the turn's link stops naming it and the file is not writable
			// for the turn. The copy streams under the walk's copy budget: a
			// refusal here fails every later run of the project and nothing
			// repairs it, and the streamed copy heals the plant at this run's
			// start. A multi-linked file that is already root's with the
			// server's gid and a stripped mode stays as it is, and openMainFiles
			// refuses a linked name at the hand-over.
			if (isQuarantinedLink(rel, st)) return null;
			if (st.isFile() && st.nlink > 1) {
				if (
					st.uid !== 0 ||
					st.gid !== ids.gid ||
					(st.mode & 0o7777) !== (st.mode & 0o1755)
				) {
					// Only a file the turn can grow counts against the budget: one
					// it owns, or one that is group or other writable. A file
					// whose size is already above the remaining budget renames
					// into the quarantine folder instead of copying, and one
					// that grows past the remaining budget during the copy does
					// the same inside replaceLinkedEntry: the run starts, and
					// the name leaves the main tree, so the turn keeps no
					// writable main file. A root file without a writable bit for
					// the turn copies as before, outside the budget.
					if (turnCanGrowLink(st, ids) && st.size > budget.remaining) {
						quarantineLinkCopy(budget, viaDir, entry, rel);
						return null;
					}
					replaceLinkedEntry(viaDir, entry, fd, st, 0, ids, budget, rel);
				}
				return null;
			}
			// OTTR-1631: skip the chown of an already-correct server entry, like
			// the chmod below skips an already-correct mode.
			if (st.uid !== 0 || st.gid !== ids.gid) chownSync(via, 0, ids.gid);
			const mode = st.mode & 0o1755;
			if (mode !== (st.mode & 0o7777)) chmodSync(via, mode);
		}
		descend = st.isDirectory();
		return descend ? fd : null;
	} finally {
		if (!descend) closeSync(fd);
	}
}

/** A symlink entry: the link itself is lchowned through its pinned parent;
 * a symlink where a closed or sticky dir belongs fails the run. */
function layoutLink(
	child: string,
	rel: string,
	role: LayoutRole,
	owner: number,
	ids: TurnIdentity,
): void {
	if (role === "closed" || role === "sticky")
		throw new Error(
			`turn-uid: refusing planted symlink ${rel} in the main checkout`,
		);
	lchownSync(child, owner, ids.gid);
}

/**
 * Read-only. The paths of the layout whose owner differs from the one the
 * layout requires. A root-owned marker means the protected layout of a
 * worktree run: the project dir, `.worktrees`, the top-level main
 * working-tree entries and every `.git` entry must be root's, except the
 * turn parts, which must be the uid's. Without the marker (a main-checkout
 * run that opened its mainFiles, or a project never protected yet) only the
 * turn parts below `.git` are checked, so a root-owned file in a card gitdir
 * (OTTR-1255) still counts. Git lock files are skipped (isGitLock).
 * Non-root returns []. At most `limit` entries.
 */
export function layoutOwnerDrift(
	projectDir: string,
	ids: TurnIdentity,
	limit = 50,
): LayoutDrift[] {
	if (process.getuid?.() !== 0) return [];
	const protectedMode = markerIsRootOwned(projectDir);
	const found: LayoutDrift[] = [];
	/** Records a drifted entry; true once the cap is reached. */
	const check = (rel: string, st: Stats): boolean => {
		const role = layoutRole(rel);
		if (!protectedMode && role !== "turn") return false;
		if (isQuarantinedLink(rel, st)) return false;
		const want = role === "turn" ? ids.uid : 0;
		if (st.uid !== want)
			found.push({ path: join(projectDir, rel), uid: st.uid, want });
		return found.length >= limit;
	};
	const top = statOf(projectDir);
	if (top === null || check("", top)) return found;
	if (protectedMode) {
		for (const entry of readdirSync(projectDir)) {
			if (entry === ".git") continue;
			const st = statOf(join(projectDir, entry));
			if (st !== null && check(entry, st)) return found;
		}
	}
	const pending = [".git"];
	for (let rel = pending.pop(); rel !== undefined; rel = pending.pop()) {
		const st = statOf(join(projectDir, rel));
		if (st === null) continue;
		if (check(rel, st)) return found;
		if (!st.isDirectory()) continue;
		let entries: string[];
		try {
			entries = readdirSync(join(projectDir, rel));
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
			throw err;
		}
		for (const entry of entries)
			if (!isGitLock(`${rel}/${entry}`)) pending.push(`${rel}/${entry}`);
	}
	return found;
}

function markerIsRootOwned(projectDir: string): boolean {
	const st = statOf(join(projectDir, ".git", MAIN_PROTECTED_MARKER));
	return st !== null && st.isFile() && st.uid === 0;
}

/**
 * Root only. Sets the owner of every drifted path to its `want`. Each path is
 * resolved per component from the pinned project dir (a planted symlink in a
 * middle part fails), and the final part is never followed. A path made
 * root's also loses group and other write, like protectMainCheckout's server
 * parts. A drift path at or below the board's fetch staging namespace
 * `.git/refs/ottr` is never chowned in place: a turn-created entry there is a
 * plant (OTTR-1559), and it moves whole into a root-only quarantine dir in the
 * closed `.git` (ensureFetchStageDir's convention, contents kept; a later pass
 * gives the moved copy to root there, where no git path reads it), under its own
 * path below the git dir so two plants that share a leaf name cannot overwrite
 * one another (OTTR-1631). Returns the count fixed.
 */
export function fixLayoutOwners(
	projectDir: string,
	ids: TurnIdentity,
	linkCopyBudget: number = MAIN_LINK_COPY_BUDGET,
): number {
	const drift = layoutOwnerDrift(projectDir, ids, Number.POSITIVE_INFINITY);
	if (drift.length === 0) return 0;
	const budget: LinkCopyBudget = {
		remaining: linkCopyBudget,
		gitAnchor: join(projectDir, ".git"),
		quarDir: null,
	};
	const projectFd = openPinnedDir(projectDir);
	try {
		let fixed = 0;
		// Lazy: only a staging plant pays for the mkdtemp.
		let quarDir: string | null = null;
		for (const d of drift) {
			// A parent repair above may have moved an entry's whole subtree, or
			// another actor removed it: gone paths need no repair.
			if (statOf(d.path) === null) continue;
			const parts = relative(projectDir, d.path).split(sep).filter(Boolean);
			const name = parts.pop();
			if (name === undefined) {
				setOwnerFd(projectFd, d.want, ids);
				fixed++;
				continue;
			}
			const rel = [...parts, name].join("/");
			if (
				d.want === 0 &&
				(rel === ".git/refs/ottr" || rel.startsWith(".git/refs/ottr/"))
			) {
				if (quarDir === null)
					quarDir = mkdtempSync(
						join(projectDir, ".git", MAIN_QUARANTINE_PREFIX),
					);
				const parentFd = pinUnder(projectFd, parts);
				try {
					// OTTR-1631: the target is the move's own path below the git dir,
					// not the bare leaf name. Two staging plants can share a leaf name
					// (a fetch/main beside a gate/main): a second rename onto the first
					// leaf would silently replace it, or fail on its shape.
					const below = parts.slice(1); // below ".git"
					mkdirSync(join(quarDir, ...below), { recursive: true });
					renameSync(
						`/proc/self/fd/${parentFd}/${name}`,
						join(quarDir, ...below, name),
					);
					fixed++;
				} catch (err) {
					if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
				} finally {
					if (parentFd !== projectFd) closeSync(parentFd);
				}
				continue;
			}
			const parentFd = pinUnder(projectFd, parts);
			try {
				if (setOwnerAt(parentFd, name, d.want, ids, budget, rel)) fixed++;
			} finally {
				if (parentFd !== projectFd) closeSync(parentFd);
			}
		}
		return fixed;
	} finally {
		closeSync(projectFd);
	}
}

/** Owner `want`:gid for one anchored child of a pinned parent; false when it
 * is gone. A multi-linked regular file is replaced with a fresh copy owned by
 * `want` (see replaceLinkedEntry): an in-place chown would flip the shared
 * inode's other name and undo the repair it pairs with. */
function setOwnerAt(
	parentFd: number,
	name: string,
	want: number,
	ids: TurnIdentity,
	budget: LinkCopyBudget,
	rel: string,
): boolean {
	const child = `/proc/self/fd/${parentFd}/${name}`;
	let fd: number;
	try {
		fd = openSync(child, oPath | oNoFollow);
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code === "ENOENT") return false;
		if (code !== "ELOOP") throw err;
		lchownSync(child, want, ids.gid);
		return true;
	}
	try {
		const st = fstatSync(fd);
		if (st.isSymbolicLink()) lchownSync(child, want, ids.gid);
		else if (st.isFile() && st.nlink > 1) {
			// The same budget rule as the run walk: only a file the turn can
			// grow can be a huge plant, a file whose size is already above the
			// remaining budget renames into the quarantine folder instead of
			// copying, and one that grows past the budget during the copy does
			// the same inside replaceLinkedEntry.
			if (
				turnCanGrowLink(st, ids) &&
				want === 0 &&
				st.size > budget.remaining
			) {
				quarantineLinkCopy(budget, `/proc/self/fd/${parentFd}`, name, rel);
				return true;
			}
			replaceLinkedEntry(
				`/proc/self/fd/${parentFd}`,
				name,
				fd,
				st,
				want,
				ids,
				budget,
				rel,
			);
		} else setOwnerFd(fd, want, ids);
		return true;
	} finally {
		closeSync(fd);
	}
}

function setOwnerFd(fd: number, want: number, ids: TurnIdentity): void {
	const via = `/proc/self/fd/${fd}`;
	chownSync(via, want, ids.gid);
	if (want !== 0) return;
	const mode = fstatSync(fd).mode;
	if ((mode & 0o7777) !== (mode & 0o1755)) chmodSync(via, mode & 0o1755);
}

/** Open `name` below a pinned directory fd as a real directory, refusing
 * symlinks and non-dirs (the anchored per-component resolve). */
function pinChild(parentFd: number, name: string): number {
	const fd = pinChildIfPresent(parentFd, name);
	if (fd === null)
		throw new Error(`turn-uid: missing workspace entry "${name}"`);
	return fd;
}

/** pinChild that returns null for an absent entry. */
function pinChildIfPresent(parentFd: number, name: string): number | null {
	try {
		return openSync(
			`/proc/self/fd/${parentFd}/${name}`,
			oPath | oNoFollow | fsConstants.O_DIRECTORY,
		);
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code === "ELOOP" || code === "ENOTDIR")
			throw new Error(
				`turn-uid: refusing planted entry "${name}" below the pinned workspace path (${code})`,
			);
		if (code === "ENOENT") return null;
		throw err;
	}
}

/** Pin the directory at `segments` below a pinned root fd, per component. */
function pinUnder(rootFd: number, segments: readonly string[]): number {
	let fd = rootFd;
	for (const name of segments) {
		const child = pinChild(fd, name);
		if (fd !== rootFd) closeSync(fd);
		fd = child;
	}
	return fd;
}

/** chownTree anchored to the exact dir entry the caller stat'ed: a swap of the
 * entry between the walk's open and its end changes the inode on the path, and
 * the run fails instead of chowning an impostor. */
function chownSameDir(dir: string, ids: TurnIdentity): void {
	const before = statOf(dir);
	if (before === null || !before.isDirectory() || before.isSymbolicLink())
		throw new Error(`turn-uid: ${dir} is not a directory`);
	chownTree(dir, ids);
	const after = statOf(dir);
	if (after === null || after.ino !== before.ino || after.dev !== before.dev)
		throw new Error(`turn-uid: ${dir} was swapped during the chown; refusing`);
}

/**
 * Root only. The worktrees parent the release seal needs
 * (docs/specs/release-admin-entry-seal.md): creates `<project>/.git/worktrees`
 * when absent and sets the sticky role (1770, root:gid) on it either way. The
 * layout walk only processes directories that exist, and git removes the
 * worktrees dir when its last entry goes, so the next `git worktree add` would
 * otherwise recreate the parent unprocessed (root's umask, no sticky bit) and
 * a scratch entry could be moved by a same-uid rename. Opens every hop with
 * O_NOFOLLOW through the pinned project fd, and throws when the result is not
 * a sticky root:gid directory, so a release never creates a scratch entry
 * beside an unprocessed parent.
 */
export function ensureWorktreesParent(
	projectDir: string,
	ids: TurnIdentity,
): void {
	if (process.getuid?.() !== 0)
		throw new Error("turn-uid: ensureWorktreesParent needs root");
	const projectFd = openPinnedDir(projectDir);
	try {
		const gitFd = pinChild(projectFd, ".git");
		try {
			let fd = pinChildIfPresent(gitFd, "worktrees");
			if (fd === null) {
				try {
					mkdirSync(`/proc/self/fd/${gitFd}/worktrees`, 0o700);
				} catch (err) {
					if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
				}
				fd = pinChild(gitFd, "worktrees");
			}
			try {
				closeDirFd(fd, "sticky", ids);
				const st = fstatSync(fd);
				if (
					!st.isDirectory() ||
					st.uid !== 0 ||
					st.gid !== ids.gid ||
					(st.mode & 0o7777) !== 0o1770
				)
					throw new Error(
						`turn-uid: the worktrees parent is not a sticky root:${ids.gid} dir after the layout; refusing`,
					);
			} finally {
				closeSync(fd);
			}
		} finally {
			closeSync(gitFd);
		}
	} finally {
		closeSync(projectFd);
	}
}

/**
 * Per-run close of one project's dir under a shared root (/data/<project>):
 * the whole tree becomes the project uid's, so the turn's session writes
 * beside the server's files succeed, and other projects cannot read it.
 * The dir entry itself sits in a root-owned parent, so the uid cannot swap
 * it during the walk.
 */
export function closeProjectDir(dir: string, ids: TurnIdentity): void {
	const st = statOf(dir);
	if (st === null) return; // Nothing here yet (a fresh project): nothing to close.
	if (!st.isDirectory() || st.isSymbolicLink()) return;
	chownSameDir(dir, ids);
	chownSync(dir, ids.uid, ids.gid);
	chmodSync(dir, 0o700);
}

/**
 * The env a turn runs with: HOME moves to the per-project layer copy when the
 * request pins a layer, else to the turn home's writable home with the flat
 * identity links. PI_CODING_AGENT_DIR follows the copy. Mutates `env` in
 * place; returns the resolved home for tests.
 */
export function applyTurnHomeEnv(
	env: Record<string, string | undefined>,
	ctx: {
		workerHome: string;
		turnHome: TurnHome;
		ids: TurnIdentity;
		copyLayer?: (layerDir: string) => string;
		resolveLayer?: (home: unknown) => string | null;
		/** Test seam for pure env transforms with no filesystem. */
		setupHome?: (home: string) => void;
		/** The run's holder token for the copy's marker line (OTTR-1179). */
		copyToken?: string;
	},
): { pinned: boolean; home: string } {
	const copyLayer =
		ctx.copyLayer ??
		((layerDir) =>
			ensureLayerCopy(
				layerDir,
				ctx.turnHome,
				ctx.workerHome,
				ctx.ids,
				undefined,
				ctx.copyToken,
			));
	const resolveLayer =
		ctx.resolveLayer ??
		((home: unknown) => resolvePinnedLayer(ctx.workerHome, home));
	const layerDir = resolveLayer(env.HOME);
	const setupHome =
		ctx.setupHome ??
		((home: string) =>
			setupTurnHome(home, ctx.workerHome, ctx.ids, true, ctx.turnHome.home));
	if (layerDir === null) {
		setupHome(ctx.turnHome.home);
		env.HOME = ctx.turnHome.home;
		applyPrivateOmpEnv(env, ctx.turnHome.home);
		return { pinned: false, home: ctx.turnHome.home };
	}
	const copy = copyLayer(layerDir);
	env.HOME = copy;
	applyPrivateOmpEnv(env, copy);
	return { pinned: true, home: copy };
}

/**
 * The omp daemon dir of one run: inside the run's own scratch. omp's default
 * (`$HOME/.omp/run/daemon`) lands in the per-project turn home, whose `.omp/run`
 * every layer copy's link shares — a second run of the project would attach to
 * the first run's daemon, and the first run's end (its cgroup kill, then the
 * scratch removal) would kill it mid-turn (OTTR-1605). omp creates the dir
 * itself, mode 0700, as the run uid.
 */
export function runDaemonDir(scratch: string): string {
	return join(scratch, "omp-daemon");
}

/** Discard inherited pointers that can redirect omp startup state outside HOME. */
function applyPrivateOmpEnv(
	env: Record<string, string | undefined>,
	home: string,
): void {
	env.PI_CODING_AGENT_DIR = join(home, ".omp", "agent");
	delete env.PI_CONFIG_DIR;
	delete env.OMP_DAEMON_DIR;
	delete env.OMP_DAEMON_TCP;
	delete env.XDG_DATA_HOME;
	delete env.XDG_STATE_HOME;
	delete env.XDG_CACHE_HOME;
}

/**
 * Shared-home store access modes (OTTR-1291): the flat worker home stays
 * traversable for turn uids, the store's dir stays sticky-writable so sqlite
 * can create its journal beside the store, and the store file stays writable
 * by every uid. bootTurnIsolation sets these once at boot;
 * ensureTurnStoreAccess restores them before each turn, because a root omp
 * run between turns resets them (dir 0700, db 0600).
 */
const WORKER_HOME_MODE = 0o711;
export const AGENT_DIR_MODE = 0o1777;
export const STORE_FILE_MODE = 0o666;

/**
 * Boot preparation, root-only: the shared home becomes traversable-but-not-
 * listable for turn uids, the flat state dirs omp writes through the pin's
 * links become sticky write-only-for-others (each uid keeps its entries
 * private), the store's dir turns sticky-writable so sqlite can create its
 * journal beside a mounted store, and the dir of every served project (one
 * with a turn home under `homesRoot`) under the shared roots gets its project
 * uid and mode 0700. Other entries (alate's `.alate`, the mirror CA dir,
 * scratch dirs) keep their owner and mode. Returns log lines; a non-root
 * daemon gets exactly the off note and changes nothing.
 */
export function bootTurnIsolation(
	workerHome: string,
	roots: string[],
	homesRoot: string,
	deps: {
		isMounted?: (path: string) => boolean;
		/** Only for tests: fires before each store chmod, so a test can swap
		 * the entry mid-check (the stat-to-open race) deterministically. */
		beforeChmod?: () => void;
	} = {},
): string[] {
	if (!isolationEnabled())
		return [
			"off: the worker daemon is not root, turns keep the legacy identity",
		];
	const notes: string[] = [];
	try {
		chmodSync(workerHome, WORKER_HOME_MODE);
	} catch (err) {
		notes.push(`home chmod failed: ${String(err)}`);
	}
	// 1733: write-and-traverse for every uid, no listing of others' entries,
	// sticky so a uid cannot remove another uid's files.
	for (const [rel, mode] of [
		[".omp/agent", AGENT_DIR_MODE],
		[".omp/agent/sessions", 0o1733],
		[".omp/logs", 0o1733],
	] as const) {
		try {
			mkdirSync(join(workerHome, rel), { recursive: true });
			chmodSync(join(workerHome, rel), mode);
		} catch (err) {
			notes.push(`${rel} prepare failed: ${String(err)}`);
		}
	}
	const db = join(workerHome, ".omp", "agent", "agent.db");
	const mounted = deps.isMounted ?? pathIsMounted;
	if (existsSync(db)) {
		// The store and the journal siblings sqlite creates beside it all need
		// the turn uids' write bit. Each entry carries its own checks: any of
		// the three can be its own bind mount, and a chmod through one would
		// change that host file's mode (the compose store mounts agent.db).
		// The sticky 1777 dir lets a turn plant a non-plain entry, and the
		// pinned open validates the descriptor, so a FIFO swapped in between
		// the stat and the open cannot block boot (OTTR-1291 review).
		for (const file of [db, `${db}-wal`, `${db}-shm`]) {
			const st = statOf(file);
			if (st === null) continue;
			if (!st.isFile()) {
				notes.push(
					`${basename(file)} is not a plain file; store mode left as it is`,
				);
				continue;
			}
			if (mounted(file)) {
				notes.push(`${basename(file)} is a mount; store mode left to the host`);
				continue;
			}
			try {
				deps.beforeChmod?.();
				chmodPinned(file, STORE_FILE_MODE, false);
			} catch (err) {
				notes.push(`${basename(file)} chmod failed: ${String(err)}`);
			}
		}
	}
	// BuildKit client material is root-0400 in the image ("workers run as
	// root"); turn uids need a read to build when the build profile is on.
	for (const cert of [
		"/certs/buildkit/client/key.pem",
		"/certs/buildkit/client/cert.pem",
		"/certs/buildkit/ca/ca.pem",
	]) {
		try {
			if (existsSync(cert)) chmodSync(cert, 0o644);
		} catch (err) {
			notes.push(`${cert} chmod failed: ${String(err)}`);
		}
	}
	const projects = servedProjects(homesRoot, notes);
	for (const root of roots) notes.push(...closeRootProjectDirs(root, projects));
	return notes;
}

/** True when the path is a mount point of this container (bind mounts included). */
function pathIsMounted(path: string): boolean {
	let mounts: string;
	try {
		mounts = readFileSync("/proc/self/mountinfo", "utf8");
	} catch {
		return false;
	}
	// mountinfo escapes space, tab and newline in the mount point field.
	const escaped = path
		.replaceAll(" ", "\\040")
		.replaceAll("\t", "\\011")
		.replaceAll("\n", "\\012");
	for (const line of mounts.split("\n")) {
		const fields = line.split(" ");
		if (fields[4] === escaped) return true;
	}
	return false;
}

/** Refusal head for a drifted store entry that sits on a mount (OTTR-1291). */
export const STORE_MOUNT_BLOCKED =
	"the shared omp store is a mount the turn uid cannot open";

/**
 * chmod a store inode through a pinned descriptor. A path chmod reads the
 * directory entry again, and the store dir is sticky-writable for every uid
 * (boot sets 1777 so sqlite can create its journals): a same-uid swap of the
 * entry between the stat and the chmod would redirect the chmod to another
 * inode. `open` with O_NOFOLLOW (plus O_DIRECTORY for dirs) binds the fd to
 * the exact inode the stat saw, and `fchmodSync` through the fd can never
 * follow a link planted afterwards (OTTR-1291 review).
 *
 * O_NONBLOCK keeps the open itself from blocking: the swap can also land a
 * FIFO on the entry, and a plain O_RDONLY open of a FIFO would hang the
 * daemon. The pinned descriptor is then the truth, not the path: fstat it
 * and refuse anything the stat-based checks never approved (OTTR-1291
 * review, race blockers).
 */
function chmodPinned(path: string, mode: number, dir: boolean): void {
	const fd = openSync(
		path,
		fsConstants.O_RDONLY |
			fsConstants.O_NONBLOCK |
			oNoFollow |
			(dir ? fsConstants.O_DIRECTORY : 0),
	);
	try {
		const st = fstatSync(fd);
		const plain = dir ? st.isDirectory() : st.isFile();
		if (!plain)
			throw new Error(
				`turn-uid: refusing store chmod of ${path} (pinned entry is not a plain ${dir ? "directory" : "file"})`,
			);
		fchmodSync(fd, mode);
	} finally {
		closeSync(fd);
	}
}

/**
 * The turn's store path must name the trusted shared store. A pinned layer
 * copy is uid-owned content, so its `agent.db` state link is a uid-mutable
 * pointer: a turn can retarget it anywhere, and a chmod that followed it
 * would hand root's chmod to an arbitrary file. Resolving a path is only a
 * read, so the check resolves the turn's path and refuses any target that
 * is not the flat store — the planted-pointer refuse the rest of the module
 * uses. A dangling link must name the store lexically, or it is a plant too.
 */
function requireTrustedStore(storePath: string, trustedDb: string): void {
	let resolved: string | null = null;
	try {
		resolved = realpathSync(storePath);
	} catch {
		// The path is absent or the link dangles.
	}
	if (resolved !== null) {
		let trustedReal: string | null = null;
		try {
			trustedReal = realpathSync(trustedDb);
		} catch {
			// The trusted store is absent: any resolvable foreign target is a plant.
		}
		if (trustedReal === null || resolved !== trustedReal)
			throw new Error(
				`turn-uid: refusing planted store link ${storePath} -> ${resolved}; the turn's store must resolve to ${trustedDb}`,
			);
		return;
	}
	const st = statOf(storePath);
	if (st === null || !st.isSymbolicLink()) return;
	let target = "";
	try {
		target = readlinkSync(storePath);
	} catch {
		// Unreadable link content: the compare below refuses it.
	}
	if (resolve(dirname(storePath), target) !== trustedDb)
		throw new Error(
			`turn-uid: refusing planted store link ${storePath} -> ${target}; the turn's store must resolve to ${trustedDb}`,
		);
}

/**
 * Per-turn store access (OTTR-1291): a root omp run between turns resets the
 * shared-home store modes (dir 0700, db 0600), and the next turn-uid turn
 * then dies opening the store. Before every spawn, verify the store chain's
 * entries and restore the boot modes. The check acts only on the trusted
 * flat chain (worker home, `.omp`, `.omp/agent`, the store files): the
 * turn-facing path is resolved and compared first, a store entry that is a
 * symlink or not a plain file refuses the run (a turn can plant its own
 * `-wal`/`-shm` entry in the sticky 1777 dir), and every chmod goes through
 * a pinned inode (chmodPinned). Mode bits only: the db is never opened for
 * reading, so the check stays fast enough to sit before each spawn.
 *
 * A drifted entry that sits on a mount is refused instead of chmodded: a
 * chmod through the mount would change the host file's mode, so the host
 * fixes the mode first. The refusal throws before any chmod, so a refused
 * turn never changes a mode. Returns the one-line drift note, or null on a
 * clean tree.
 */
export function ensureTurnStoreAccess(
	workerHome: string,
	storePath: string,
	ids: TurnIdentity,
	deps: {
		isMounted?: (path: string) => boolean;
		/** Only for tests: fires before each store chmod, so a test can swap
		 * the entry mid-check (the stat-to-open race) deterministically. */
		beforeChmod?: () => void;
	} = {},
): string | null {
	const agentDir = join(workerHome, ".omp", "agent");
	const dbFile = join(agentDir, "agent.db");
	requireTrustedStore(storePath, dbFile);
	const mounted = deps.isMounted ?? pathIsMounted;
	// The chain dirs carry no table mode of their own except the two the boot
	// table owns; a symlink or non-dir at any of them is a plant. `.omp` has
	// no table mode (boot never sets one), so it is only verified.
	for (const [path, name] of [
		[workerHome, "."],
		[join(workerHome, ".omp"), ".omp"],
		[agentDir, ".omp/agent"],
	] as const) {
		const st = statOf(path);
		if (st !== null && st.isDirectory() && !st.isSymbolicLink()) continue;
		throw new Error(
			`turn-uid: refusing planted store dir ${path} (${name} is ${
				st === null
					? "missing"
					: st.isSymbolicLink()
						? "a symlink"
						: "not a directory"
			})`,
		);
	}
	// One entry per path the turn opens: the worker home itself (every uid
	// traverses it), the store's dir (every uid creates the journal beside
	// the store), and the store with its sqlite siblings (every uid reads
	// and writes them). Names ride the drift note; the store files keep
	// their sqlite names.
	const entries: {
		path: string;
		name: string;
		need: number;
		mode: number;
		dir: boolean;
	}[] = [
		{
			path: workerHome,
			name: ".",
			need: 0o001,
			mode: WORKER_HOME_MODE,
			dir: true,
		},
		{
			path: agentDir,
			name: ".omp/agent",
			need: 0o003,
			mode: AGENT_DIR_MODE,
			dir: true,
		},
	];
	for (const suffix of ["", "-wal", "-shm"] as const) {
		const file = dbFile + suffix;
		entries.push({
			path: file,
			name: basename(file),
			need: 0o006,
			mode: STORE_FILE_MODE,
			dir: false,
		});
	}
	const blocked: { path: string; mode: number }[] = [];
	const drifted: {
		path: string;
		name: string;
		mode: number;
		from: number;
		dir: boolean;
	}[] = [];
	for (const entry of entries) {
		const st = statOf(entry.path);
		if (st === null) continue; // A missing entry (no db yet) carries no mode bits.
		const plain = entry.dir ? st.isDirectory() : st.isFile();
		if (!plain || st.isSymbolicLink())
			throw new Error(
				`turn-uid: refusing planted store entry ${entry.path} (${
					entry.name
				} is ${
					st.isSymbolicLink()
						? "a symlink"
						: `not a plain ${entry.dir ? "directory" : "file"}`
				})`,
			);
		if ((st.mode & entry.need) === entry.need) continue; // Healthy.
		if (mounted(entry.path)) {
			blocked.push({ path: entry.path, mode: st.mode });
			continue;
		}
		drifted.push({
			path: entry.path,
			name: entry.name,
			mode: entry.mode,
			from: st.mode & 0o7777,
			dir: entry.dir,
		});
	}
	if (blocked.length > 0) {
		const first = blocked[0]!;
		throw new Error(
			`${STORE_MOUNT_BLOCKED}: ${first.path} (mode ${(first.mode & 0o777).toString(8)}); chmod through the mount would change the host file - fix the mode on the host (a+rw on the store file, a+rwx on its folder), then reply`,
		);
	}
	if (drifted.length === 0) return null;
	for (const entry of drifted) {
		deps.beforeChmod?.();
		chmodPinned(entry.path, entry.mode, entry.dir);
	}
	const restored = drifted
		.map(
			(entry) =>
				`${entry.name} ${entry.from.toString(8)}->${entry.mode.toString(8)}`,
		)
		.join(", ");
	return `turn-uid: shared store modes drifted for uid ${ids.uid}; restored ${restored}`;
}

/**
 * The projects this stack's turns have run for: prepareTurnHome makes one
 * root-owned dir per project directly under the turn-homes root, and turn
 * uids cannot create entries there. The worker gets no board project list
 * at boot, so this is the list the boot sweep trusts. A missing root means
 * no project ran yet; an unreadable one sweeps nothing and notes why.
 */
export function servedProjects(
	homesRoot: string,
	notes: string[],
): Set<string> {
	try {
		return new Set(
			readdirSync(homesRoot, { withFileTypes: true })
				.filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
				.map((entry) => entry.name),
		);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT")
			notes.push(
				`${homesRoot} unreadable, no project dir closed: ${String(err)}`,
			);
		return new Set();
	}
}

/** chown+close the dir of each served project directly under one shared root;
 * every other entry stays as it is; per-entry failures note. */
function closeRootProjectDirs(
	root: string,
	projects: ReadonlySet<string>,
): string[] {
	const notes: string[] = [];
	let entries: Dirent[];
	try {
		entries = readdirSync(root, { withFileTypes: true });
	} catch {
		return notes; // A root this worker does not mount (compose contract).
	}
	for (const entry of entries) {
		if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
		if (!projects.has(entry.name)) continue;
		try {
			const dir = join(root, entry.name);
			const ids = projectTurnUid(entry.name);
			// A protected main checkout (OTTR-1365) keeps its root-owned project dir,
			// and so does the root:gid dir a main-checkout run left (01770) or a
			// worktree run left (0750): a uid-owned one would let the turn rename
			// .git before the next protected run.
			if (markerIsRootOwned(dir)) {
				chownSync(dir, 0, ids.gid);
				chmodSync(dir, 0o750);
				continue;
			}
			const st = lstatSync(dir);
			const mode = st.mode & 0o7777;
			if (
				st.uid === 0 &&
				st.gid === ids.gid &&
				(mode === 0o1770 || mode === 0o750)
			)
				continue;
			chownSync(dir, ids.uid, ids.gid);
			chmodSync(dir, 0o700);
		} catch (err) {
			notes.push(`${join(root, entry.name)} close failed: ${String(err)}`);
		}
	}
	return notes;
}

// ---------------------------------------------------------------------------
// Project identity provisioning (OTTR-1184)
// ---------------------------------------------------------------------------

import { dlopen, FFIType, ptr, suffix } from "bun:ffi";

/** Where the passwd and group snapshots live; tests point these at temp files. */
export interface ProvisionPaths {
	/** Default /etc/passwd. */
	passwd?: string;
	/** Default /etc/group. */
	group?: string;
}

/** One line's colon-separated fields; field 3 is the numeric id. */
function numericIdInLine(line: string): number | null {
	const fields = line.split(":");
	const id = Number(fields[2]);
	return fields.length >= 3 && Number.isInteger(id) ? id : null;
}

function firstFieldName(line: string): string {
	return line.split(":")[0] ?? "";
}

/** The entry names this project's own passwd/group record may carry. */
function ownIdentityNames(id: number): string[] {
	return [`ottr-${id}`, `ottr-${id}-r2`, `ottr-${id}-r3`, `ottr-${id}-r4`];
}

/**
 * Fail closed on an occupied id (OTTR-1193): when an entry with this numeric
 * id already exists, every such entry must be this project's own record —
 * name `ottr-<id>` or `-r2..-r4`, the id itself and, for passwd, this turn
 * home. An unrelated account at the hashed id would run the project's turns
 * under that principal and let it read the 0700 turn home, so any other
 * entry throws, mirroring provisionName's name-conflict behavior. Returns
 * true only when the id is free and provisioning must add the entry.
 */
function idFreeOrOwn(
	content: string,
	id: number,
	home: string | null,
): boolean {
	let occupied = false;
	for (const line of content.split("\n")) {
		if (numericIdInLine(line) !== id) continue;
		occupied = true;
		const fields = line.split(":");
		const name = fields[0] ?? "";
		if (
			!ownIdentityNames(id).includes(name) ||
			(home !== null && fields[5] !== home)
		) {
			throw new Error(
				`turn-uid: id ${id} is held by an unrelated account ${JSON.stringify(name)}; refusing to share the project identity`,
			);
		}
	}
	return !occupied;
}

/**
 * A passwd/group entry name for the uid: `ottr-<uid>`, falling back to `-r2`
 * through `-r4` when that exact name is already bound to a different id. All
 * four taken fails the run (fail closed): provisioning must never reuse a
 * name that maps to another uid.
 */
function provisionName(content: string, uid: number): string {
	for (const name of ownIdentityNames(uid)) {
		const bound = content
			.split("\n")
			.find((line) => firstFieldName(line) === name);
		if (bound === undefined || numericIdInLine(bound) === uid) return name;
	}
	throw new Error(
		`turn-uid: no free passwd/group name for uid ${uid} (ottr-${uid}, -r2..-r4 all taken)`,
	);
}

/**
 * Passwd and group entries for one project uid (OTTR-1184): idempotent,
 * fail closed. Group entry first, then passwd entry, so a passwd entry never
 * names a gid the group file lacks.
 */
export function ensureProjectIdentity(
	project: string,
	ids: TurnIdentity,
	turnHome: TurnHome,
	paths: ProvisionPaths = {},
): void {
	assertProjectSegment(project);
	const uid = String(ids.uid);
	const gid = String(ids.gid);

	const groupPath = paths.group ?? "/etc/group";
	const groupContent = existsSync(groupPath)
		? readFileSync(groupPath, "utf8")
		: "";
	if (idFreeOrOwn(groupContent, ids.gid, null)) {
		const name = provisionName(groupContent, ids.gid);
		appendIdentityLine(groupPath, groupContent, `${name}:x:${gid}:`);
	}

	const passwdPath = paths.passwd ?? "/etc/passwd";
	const passwdContent = existsSync(passwdPath)
		? readFileSync(passwdPath, "utf8")
		: "";
	if (idFreeOrOwn(passwdContent, ids.uid, turnHome.home)) {
		const name = provisionName(passwdContent, ids.uid);
		appendIdentityLine(
			passwdPath,
			passwdContent,
			`${name}:x:${uid}:${gid}:Ottr turn uid for ${project}:${turnHome.home}:/bin/false`,
		);
	}
}

/** Append one entry, guarding a missing trailing newline on the snapshot. */
function appendIdentityLine(path: string, content: string, line: string): void {
	const prefix = content !== "" && !content.endsWith("\n") ? "\n" : "";
	appendFileSync(path, `${prefix}${line}\n`);
}

/**
 * Strip inherited git identity env overrides and pin the project identity
 * through GIT_CONFIG_GLOBAL (OTTR-1184): env ident vars beat every git config
 * scope, so a turn's own env must never carry them; the project identity
 * rides a daemon-owned config file whose [user] is only the fallback — the
 * included turn-home gitconfig (OTTR-693) and repo-local config still win.
 */
export function applyTurnGitEnv(
	env: Record<string, string | undefined>,
	project: string,
	turnHome: TurnHome,
): void {
	delete env.GIT_AUTHOR_NAME;
	delete env.GIT_AUTHOR_EMAIL;
	delete env.GIT_COMMITTER_NAME;
	delete env.GIT_COMMITTER_EMAIL;

	// Git uses the ident verbatim in commits; the display name keeps only
	// printable, non-bracket characters, the email only a safe local-part slug.
	const name = `${project
		.replace(/[\p{Cc}<>]/gu, " ")
		.replace(/\s+/g, " ")
		.trim()} turn`.slice(0, 100);
	const slug =
		project.replace(/[^\p{L}\p{N}._-]/gu, "-").slice(0, 64) || "project";
	const email = `ottr+${slug}@localhost`;

	const homePath =
		typeof env.HOME === "string" && env.HOME !== "" ? env.HOME : turnHome.home;
	const gitconfigPath = join(turnHome.provision, "gitconfig");
	writeFileSync(
		gitconfigPath,
		`# Project turn identity (OTTR-1184): classic isolated turns point GIT_CONFIG_GLOBAL
# here. The [user] section below is only the fallback for a turn home without
# its own git identity: the include comes after it, so keys in the turn home's
# .gitconfig win (OTTR-693), and repo-local config wins over both.
[user]
	name = ${name}
	email = ${email}

[include]
	path = ${homePath}/.gitconfig
`,
	);
	env.GIT_CONFIG_GLOBAL = gitconfigPath;
}

/** The soft RLIMIT_NPROC floor a daemon passes to its children (OTTR-1184). */
const FORK_CAPACITY_FLOOR = 4096;

const RLIMIT_NPROC = 6;
const UNLIMITED = 18446744073709551615n;

/** setrlimit(RLIMIT_NPROC) through libc; loaded once per process. */
let setrlimit: ((resource: number, limits: BigUint64Array) => void) | null =
	null;
function libcSetrlimit(): (resource: number, limits: BigUint64Array) => void {
	if (setrlimit === null) {
		const lib = dlopen(`libc.${suffix}`, {
			setrlimit: {
				args: [FFIType.i32, FFIType.ptr],
				returns: FFIType.i32,
			},
		});
		const symbol = lib.symbols.setrlimit;
		setrlimit = (resource, limits) => {
			const rc = symbol(resource, ptr(limits));
			if (rc !== 0) {
				throw new Error(`setrlimit(RLIMIT_NPROC) failed, errno ${rc}`);
			}
		};
	}
	return setrlimit;
}

function parseMaxProcesses(
	content: string,
): { soft: number; hard: number } | null {
	for (const line of content.split("\n")) {
		const fields = line.split(/\s+/);
		if (fields[0] !== "Max" || fields[1] !== "processes") continue;
		const parse = (field: string | undefined): number | null => {
			if (field === "unlimited") return Infinity;
			const value = Number(field);
			return Number.isInteger(value) && value >= 0 ? value : null;
		};
		// 1-based fields: Max(1) processes(2) soft(3) hard(4).
		const soft = parse(fields[2]);
		const hard = parse(fields[3]);
		if (soft === null || hard === null) return null;
		return { soft, hard };
	}
	return null;
}

/**
 * Boot check that the daemon's children can fork (OTTR-1184): raises the soft
 * RLIMIT_NPROC the daemon passes to its children when it sits below the
 * floor. Returns a boot note line, or null when nothing changed.
 */
export function ensureForkCapacity(
	deps: {
		limitsPath?: string;
		setLimit?: (soft: bigint, hard: bigint) => void;
		floor?: number;
	} = {},
): string | null {
	const limitsPath = deps.limitsPath ?? "/proc/self/limits";
	const floor = deps.floor ?? FORK_CAPACITY_FLOOR;
	let parsed: { soft: number; hard: number } | null;
	try {
		parsed = parseMaxProcesses(readFileSync(limitsPath, "utf8"));
	} catch {
		parsed = null;
	}
	if (parsed === null) {
		return `fork capacity: could not read max processes from ${limitsPath}`;
	}
	const { soft, hard } = parsed;
	if (soft === Infinity) return null;
	if (soft >= floor) return null;
	const target = hard === Infinity ? floor : Math.min(floor, hard);
	if (target <= soft) return null;
	try {
		const raise =
			deps.setLimit ??
			((limitSoft, limitHard) =>
				libcSetrlimit()(
					RLIMIT_NPROC,
					new BigUint64Array([BigInt(limitSoft), BigInt(limitHard)]),
				));
		raise(BigInt(target), hard === Infinity ? UNLIMITED : BigInt(hard));
	} catch (cause) {
		return `fork capacity: raise failed: ${String(cause)}`;
	}
	return `fork capacity: max processes soft ${soft} -> ${target}`;
}

// The child of prepareLocalRunOwnership.
if (import.meta.main) {
	const [
		sessionDir = "",
		workspaceRoot = "",
		cwd = "",
		project = "",
		uid,
		gid,
	] = Bun.argv.slice(2);
	const ids = { uid: Number(uid), gid: Number(gid) };
	try {
		prepareRunWorkspace(cwd, ids, workspaceRoot, project);
		mkdirSync(sessionDir, { recursive: true });
		closeProjectDir(dirname(sessionDir), ids);
	} catch (err) {
		console.error(errmsg(err));
		process.exitCode = 1;
	}
}

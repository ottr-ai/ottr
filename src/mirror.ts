import { promises as dnsPromises } from "node:dns";
import {
	chownSync,
	closeSync,
	existsSync,
	fchownSync,
	constants as fsConstants,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	type Stats,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";

/** Public npm hostname every client keeps; the hosts pin retargets only this name. */
export const MIRROR_NPM_HOSTNAME = "registry.npmjs.org";
export const MIRROR_NPM_SERVICE = "verdaccio";
export const MIRROR_NPM_PORT = 443;
export const MAVEN_SERVICE = "reposilite";
export const MAVEN_PORT = 8080;
export const MAVEN_MIRROR_URL = `http://${MAVEN_SERVICE}:${MAVEN_PORT}/central`;
export const HOSTS_BEGIN =
	"# ottr-mirror begin (managed by ottr; docs/specs/package-mirror.md)";
export const HOSTS_END = "# ottr-mirror end";

/** Managed block in the system CA bundle (bun and every OpenSSL consumer). */
export const SYSTEM_CA_BEGIN =
	"# ottr-mirror CA begin (managed by ottr; docs/specs/package-mirror.md)";
export const SYSTEM_CA_END = "# ottr-mirror CA end";

/** Content marker of every mirror-managed file; removal checks it before deleting. */
const MANAGED_MARKER = "ottr-mirror managed file";
const GRADLE_INIT_SCRIPT_NAME = "zz-ottr-mirror.gradle";
/** Per-turn CA state under the turn home (created and owned by the wiring). */
const TURN_CA_DIRNAME = ".ottr-mirror";

/**
 * The mirror CA bytes the server daemon's trust store holds (bun reads
 * NODE_EXTRA_CA_CERTS once at boot, measured): a boot-time snapshot, taken by
 * `snapshotBootMirrorCa` before any turn preparation runs.
 */
let bootMirrorCa: string | null = null;
let bootMirrorCaCaptured = false;

/**
 * Captures the mirror CA file's bytes exactly once per process: the bytes as
 * they stood at the earliest moment JS can observe them, which is what the
 * daemon's boot-time trust took in. First capture wins — a later call (the
 * server boot point, or anything a future edit adds) can never adopt bytes
 * written after process start, so a rotation that lands between module
 * evaluation and any boot point cannot re-arm the gate against a
 * certificate the daemon cannot verify. A rotation requires the server
 * restart (docs/WORKERS.md "The compose mirror profile"): the fresh process
 * captures the rotated file. The merge gate compares the live file against
 * this snapshot, and a rotated CA without a restart keeps npm unwired.
 */
export function snapshotBootMirrorCa(): void {
	if (bootMirrorCaCaptured) return;
	bootMirrorCaCaptured = true;
	const raw = readBytesOrNull(mirrorCaPath());
	bootMirrorCa = raw === null ? null : raw.toString("utf8");
}

/**
 * Test seam: forgets the captured snapshot, so the next
 * `snapshotBootMirrorCa` call acts as a fresh process boot.
 */
export function resetBootMirrorCaForTests(): void {
	bootMirrorCaCaptured = false;
	bootMirrorCa = null;
}

/**
 * The merge gate's trust half: the boot snapshot must exist and still match
 * the live CA file byte for byte. A server that booted before the mirror
 * profile ever ran holds no snapshot, and a rotation that skipped the server
 * restart changed the file under the snapshot — both keep npm unwired.
 */
export function bootTrustsMirrorCa(): boolean {
	if (bootMirrorCa === null) return false;
	const live = readBytesOrNull(mirrorCaPath());
	return live !== null && live.toString("utf8") === bootMirrorCa;
}

/** The boot snapshot's bytes, for the write-point re-check (trustedCaBytes). */
export function bootMirrorCaSnapshot(): string | null {
	return bootMirrorCa;
}

/** CA written by the mirror-certs one-off; present only when the mirror profile runs. */
export function mirrorCaPath(dataDir?: string): string {
	return join(
		dataDir ?? process.env.OTTR_DATA_DIR ?? "/data",
		"_mirror",
		"ca.pem",
	);
}

/** Resolves the host's address after a successful TCP connect, or null on any failure. */
export type MirrorProbe = (
	host: string,
	port: number,
	timeoutMs: number,
) => Promise<string | null>;

/**
 * Default probe: TCP connect against the looked-up address; never throws. The
 * DNS lookup itself is capped at the same timeout — a slow-NXDOMAIN resolver
 * must not add seconds to every turn start, so a probe costs ~2x timeoutMs.
 */
export const defaultProbe: MirrorProbe = async (host, port, timeoutMs) => {
	let address: string;
	try {
		address = await lookupCapped(host, timeoutMs);
	} catch {
		return null;
	}
	const { promise, resolve } = Promise.withResolvers<string | null>();
	const socket = createConnection({ host: address, port });
	let settled = false;
	const finish = (value: string | null): void => {
		if (settled) return;
		settled = true;
		socket.destroy();
		resolve(value);
	};
	socket.setTimeout(timeoutMs);
	socket.once("connect", () => finish(address));
	socket.once("timeout", () => finish(null));
	socket.once("error", () => finish(null));
	return promise;
};

/** The lookup raced against the probe timeout; the loser still settles the race. */
async function lookupCapped(host: string, timeoutMs: number): Promise<string> {
	const timeout = Promise.withResolvers<never>();
	const timer = setTimeout(
		() => timeout.reject(new Error(`dns lookup exceeded ${timeoutMs}ms`)),
		timeoutMs,
	);
	timer.unref();
	try {
		return await Promise.race([
			dnsPromises.lookup(host).then((result) => result.address),
			timeout.promise,
		]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Negative-result cache for the default-probe path only (the hooks' path);
 * injected probes and the test override bypass it entirely. A service that
 * failed to resolve is treated as down for NEGATIVE_TTL_MS, so fixture-heavy
 * suite runs pay one lookup per service per minute instead of one per turn.
 * Positives are never cached: every wired turn re-resolves the IP fresh.
 */
const NEGATIVE_TTL_MS = 60_000;
const negativeUntil: { npm: number; maven: number } = { npm: 0, maven: 0 };

/** Test seams: clears the negative cache / swaps the probe on the hooks' path. */
export function resetMirrorProbeCache(): void {
	negativeUntil.npm = 0;
	negativeUntil.maven = 0;
}

let probeOverride: MirrorProbe | null = null;

/** Test-only: pins the probe the hooks' path uses (merge fixtures cannot inject). */
export function setMirrorProbeForTests(probe: MirrorProbe | null): void {
	probeOverride = probe;
}

export interface MirrorWiringOptions {
	/** The turn's effective HOME (turn home, or the merge runtime home). */
	home: string;
	/** Mutated in place; NODE_EXTRA_CA_CERTS is the only key the wiring sets. */
	env: Record<string, string | undefined>;
	/** The run's turn identity; created dirs and files are handed to this uid. */
	ids?: { uid: number; gid: number };
	/** Trusted, real gradle home (the merge preparation's state dir); when set
	 * it replaces the GRADLE_USER_HOME-derived path, whose `.gradle` in a
	 * merge runtime home is a daemon link the wiring must not follow. */
	gradleHome?: string;
	/** The hosts file to pin, or `false` for a container whose long-lived
	 * processes must never see the pin (the server: bun loads its trust store
	 * once at boot, so a pin here could outrun the daemon's trust). `false`
	 * leaves npm unwired: installs keep the public registry, and the hosts
	 * file, the system CA bundle and the env stay untouched. */
	hostsPath?: string | false;
	/** Overrides OTTR_DATA_DIR for the CA path (tests). */
	dataDir?: string;
	/** Overrides the system CA bundle path (tests). */
	systemCaPath?: string;
	/**
	 * The CA bytes the caller's trust actually holds (the server daemon's
	 * boot snapshot). When set, wireNpm pins only if the file it reads at
	 * write time still matches byte for byte — a rotation that lands between
	 * the caller's gate check and the pin write (the probe await) refuses
	 * the pin here, at the write, instead of after it.
	 */
	trustedCaBytes?: string;
	probeTimeoutMs?: number;
	probe?: MirrorProbe;
}

const GRADLE_INIT_SCRIPT = `// ${MANAGED_MARKER} (docs/specs/package-mirror.md); rewritten per turn, deleted when the mirror is down.
allprojects {
    buildscript {
        repositories {
            maven {
                url '${MAVEN_MIRROR_URL}'
                allowInsecureProtocol = true
            }
        }
    }
    repositories {
        maven {
            url '${MAVEN_MIRROR_URL}'
            allowInsecureProtocol = true
        }
    }
}
beforeSettings { settings ->
    settings.pluginManagement {
        repositories {
            maven {
                url '${MAVEN_MIRROR_URL}'
                allowInsecureProtocol = true
            }
        }
    }
}
`;

const MAVEN_SETTINGS_XML = `<?xml version="1.0" encoding="UTF-8"?>
<!-- ${MANAGED_MARKER} (docs/specs/package-mirror.md); written only when no settings.xml exists, deleted when the mirror is down. -->
<settings xmlns="http://maven.apache.org/SETTINGS/1.2.0"
          xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
          xsi:schemaLocation="http://maven.apache.org/SETTINGS/1.2.0 https://maven.apache.org/xsd/settings-1.2.0.xsd">
  <mirrors>
    <mirror>
      <id>ottr-mirror-central</id>
      <name>ottr package mirror</name>
      <url>${MAVEN_MIRROR_URL}</url>
      <mirrorOf>central</mirrorOf>
    </mirror>
  </mirrors>
</settings>
`;

const isErrno = (err: unknown, code: string): boolean =>
	typeof err === "object" && err !== null && "code" in err && err.code === code;

const lstatOf = (path: string) => lstatSync(path, { throwIfNoEntry: false });

/**
 * Cuts a managed block between two markers, keeping every other byte. A begin
 * marker without its end (a truncated earlier write) removes to end of file.
 */
function stripManagedBlock(
	raw: Buffer,
	beginMarker: string,
	endMarker: string,
): { text: Buffer; hadBlock: boolean } {
	const begin = raw.indexOf(Buffer.from(beginMarker));
	if (begin < 0) return { text: raw, hadBlock: false };
	const endMarkerAt = raw.indexOf(Buffer.from(endMarker), begin);
	let end = raw.length;
	if (endMarkerAt >= 0) {
		end = endMarkerAt + endMarker.length;
		if (raw[end] === 0x0a) end += 1;
	}
	return {
		text: Buffer.concat([raw.subarray(0, begin), raw.subarray(end)]),
		hadBlock: true,
	};
}

function readBytesOrNull(path: string): Buffer | null {
	try {
		return readFileSync(path);
	} catch (err) {
		if (isErrno(err, "ENOENT")) return null;
		throw err;
	}
}

/** bun-types (and Bun's runtime constants) omit Linux's O_PATH; the value is
 * a stable Linux ABI constant (asm-generic/fcntl.h: O_PATH 010000000). The
 * wiring pins intermediate dirs with it: an O_PATH open needs only search
 * (x) permission, so a walk into a 0711 scratch root keeps working for a
 * non-root development daemon, exactly like the lstat walk it replaces. A
 * kernel without O_PATH fails the opens below and the wiring refuses. */
const fsConstantsEx = fsConstants as typeof fsConstants & { O_PATH?: number };
const oPath =
	typeof fsConstantsEx.O_PATH === "number" ? fsConstantsEx.O_PATH : 0o10000000;

/** The open set that pins one real directory inode: search-only (O_PATH),
 * never following a link on the final name. A planted symlink can return a
 * link's fd, so every pin re-checks the held inode (fstat) before use; a
 * non-directory fails the walk instead of silently redirecting it. */
const PIN_DIR_FLAGS = oPath | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW;

/** The magic-link path of a pinned fd: the kernel resolves it to the exact
 * inode the fd holds, so later path work never re-reads a name an attacker
 * can swap between two syscalls (the soundness rule in src/turnUid.ts). */
const viaFd = (fd: number): string => `/proc/self/fd/${fd}`;

/**
 * Write that never follows a symlink, anchored to a pinned parent fd: the
 * open resolves only the final name below the pinned inode, so a symlink
 * swapped into any home name between the walk and this write cannot point
 * the root daemon's write outside the home (OTTR-1640). A planted
 * `settings.xml -> /etc/passwd` still fails with ELOOP, O_NONBLOCK keeps a
 * planted FIFO from blocking the open (ENXIO without a reader), and the
 * held-fd check fails anything but a regular file before the first byte.
 * The ownership handover runs on the held fd (chownFd), never on the path
 * (OTTR-1607). Returns false when the pinned tree vanished mid-flight; the
 * caller refuses its wire.
 */
function safeWriteFileAt(
	dirFd: number,
	name: string,
	data: string | Buffer,
	mode: number,
	owner?: { uid: number; gid: number },
): boolean {
	let fd: number;
	try {
		fd = openSync(
			`${viaFd(dirFd)}/${name}`,
			fsConstants.O_WRONLY |
				fsConstants.O_CREAT |
				fsConstants.O_TRUNC |
				fsConstants.O_NOFOLLOW |
				fsConstants.O_NONBLOCK,
			mode,
		);
	} catch (err) {
		// With O_CREAT below a live pinned parent, ENOENT has one cause: the
		// pinned tree was removed mid-flight (a lost race). The wiring
		// refuses instead of failing the turn.
		if (isErrno(err, "ENOENT")) return false;
		throw err;
	}
	try {
		if (!fstatSync(fd).isFile())
			throw new Error(`refusing ${name}: not a regular file`);
		writeFileSync(fd, data);
		if (owner !== undefined) chownFd(fd, owner);
	} finally {
		closeSync(fd);
	}
	return true;
}

/**
 * O_NOFOLLOW read below a pinned parent fd; null on a missing file, a
 * planted symlink on the name, or anything but a regular file. O_NONBLOCK
 * keeps a planted FIFO from blocking the daemon on the open, and the
 * held-fd check refuses one that carries a reader (OTTR-1607).
 */
function safeReadTextAt(dirFd: number, name: string): string | null {
	let fd: number;
	try {
		fd = openSync(
			`${viaFd(dirFd)}/${name}`,
			fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
		);
	} catch (err) {
		// ENXIO: a Unix socket refuses every open. It is a foreign entry
		// like a FIFO with a reader: read null, leave it alone.
		if (
			isErrno(err, "ENOENT") ||
			isErrno(err, "ELOOP") ||
			isErrno(err, "ENXIO")
		)
			return null;
		throw err;
	}
	try {
		if (!fstatSync(fd).isFile()) return null;
		return readFileSync(fd, "utf8");
	} finally {
		closeSync(fd);
	}
}

/**
 * O_NOFOLLOW read by path; null on a missing file, a planted symlink on
 * the last part, or anything but a regular file. O_NONBLOCK keeps a
 * planted FIFO from blocking the daemon on the open (OTTR-1607). The CA
 * file is board-owned (the one-off mirror run wrote it under the data
 * dir), so the by-name read keeps main's trust: only the final component
 * is refused, a symlinked data dir still resolves.
 */
function safeReadText(path: string): string | null {
	let fd: number;
	try {
		fd = openSync(
			path,
			fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
		);
	} catch (err) {
		if (
			isErrno(err, "ENOENT") ||
			isErrno(err, "ELOOP") ||
			isErrno(err, "ENXIO")
		)
			return null;
		throw err;
	}
	try {
		if (!fstatSync(fd).isFile()) return null;
		return readFileSync(fd, "utf8");
	} finally {
		closeSync(fd);
	}
}

/**
 * True when anything — file, directory, FIFO, dangling symlink, Unix
 * socket — occupies `name` below the pinned parent fd; only a missing
 * entry answers false, so the maven write never displaces an operator-
 * provisioned entry. The lstat looks before anyone opens: a socket, an
 * unreadable file or a directory of any mode cannot fail the check
 * (the parent stays pinned, so the lookup still lands inside the
 * pinned inode).
 */
function nameOccupied(dirFd: number, name: string): boolean {
	return (
		lstatSync(`${viaFd(dirFd)}/${name}`, { throwIfNoEntry: false }) !==
		undefined
	);
}

/**
 * Delete-path unlink below a pinned parent fd: the lstat runs before any
 * open, so a missing entry, a directory of any mode, a symlink, a socket
 * or a FIFO is skipped without opening it. Only a regular file is read
 * (the marker check), and a read that answers EACCES counts as foreign:
 * the entry stays. The unlink lands inside the pinned inode, so a symlink
 * swapped into any home name can never turn the delete against another
 * path (OTTR-1640).
 */
function unlinkManagedFileAt(dirFd: number, name: string): void {
	const st = lstatSync(`${viaFd(dirFd)}/${name}`, { throwIfNoEntry: false });
	if (st === undefined || !st.isFile()) return;
	let content: string | null;
	try {
		content = safeReadTextAt(dirFd, name);
	} catch (err) {
		if (isErrno(err, "EACCES")) return;
		throw err;
	}
	if (content === null || !content.includes(MANAGED_MARKER)) return;
	try {
		unlinkSync(`${viaFd(dirFd)}/${name}`);
	} catch (err) {
		// Already gone (a concurrent removal): the delete's goal is met.
		if (!isErrno(err, "ENOENT")) throw err;
	}
}

/**
 * Anchored open of one child name below a pinned directory fd. "missing"
 * is ENOENT; null is a planted symlink (ELOOP) or a non-directory
 * (ENOTDIR): both refuse the walk instead of following. Every other error
 * propagates.
 */
function pinChildDir(
	parentFd: number,
	name: string,
): { fd: number } | "missing" | null {
	try {
		const fd = openSync(`${viaFd(parentFd)}/${name}`, PIN_DIR_FLAGS);
		// O_PATH|O_NOFOLLOW can return a symlink's fd instead of failing:
		// refuse it (and any non-directory) before the walk descends. A
		// failed stat closes the fd it would have leaked.
		let st: Stats;
		try {
			st = fstatSync(fd);
		} catch (statErr) {
			closeSync(fd);
			throw statErr;
		}
		if (st.isSymbolicLink() || !st.isDirectory()) {
			closeSync(fd);
			return null;
		}
		return { fd };
	} catch (err) {
		if (isErrno(err, "ENOENT")) return "missing";
		if (isErrno(err, "ELOOP") || isErrno(err, "ENOTDIR")) return null;
		throw err;
	}
}

/**
 * Creates one directory level inside a pinned parent (never recursive:
 * recursive mkdir follows planted symlinks silently) and hands the new
 * inode to the owner through its fd (chownFd). The mkdir lands inside the
 * pinned parent no matter what happens to the names above it, and the
 * follow-up open refuses a symlink swapped into the name (OTTR-1640).
 */
function mkdirChildDir(
	parentFd: number,
	name: string,
	owner: { uid: number; gid: number } | undefined,
): { fd: number } | null {
	try {
		mkdirSync(`${viaFd(parentFd)}/${name}`, { mode: 0o755 });
	} catch (err) {
		// ENOENT: the pinned parent itself was removed mid-flight — a lost
		// race the walk refuses. EEXIST is fine (the pin below re-checks).
		if (isErrno(err, "ENOENT")) return null;
		if (!isErrno(err, "EEXIST")) throw err;
	}
	const pinned = pinChildDir(parentFd, name);
	if (pinned === null || pinned === "missing") return null;
	if (owner !== undefined) {
		try {
			chownFd(pinned.fd, owner);
		} catch (chownErr) {
			// A failed ownership handover closes the child fd it would
			// have leaked; the caller never sees it.
			closeSync(pinned.fd);
			throw chownErr;
		}
	}
	return pinned;
}

/**
 * Hands an already-open fd's inode to the turn uid, best effort: a
 * non-root daemon (development) cannot chown, and the wiring still works —
 * the ownership only decides whether the uid may manage its own caches.
 * The fd pins the inode, so a same-uid rename or symlink swap after the
 * open cannot retarget the chown outside the tree (the soundness rule in
 * src/turnUid.ts).
 */
function chownFd(fd: number, owner: { uid: number; gid: number }): void {
	try {
		fchownSync(fd, owner.uid, owner.gid);
	} catch (err) {
		if (isErrno(err, "EBADF")) {
			// O_PATH pins reject fchown (EBADF): chown through the fd's magic
			// link, which resolves to the pinned inode itself, never to a
			// name a concurrent swap can retarget (the soundness rule in
			// src/turnUid.ts). The fallback ignores EPERM like the direct
			// call above: a non-root daemon cannot chown, and the wiring is
			// not broken by that.
			try {
				chownSync(viaFd(fd), owner.uid, owner.gid);
			} catch (fallbackErr) {
				if (!isErrno(fallbackErr, "EPERM")) throw fallbackErr;
			}
			return;
		}
		if (!isErrno(err, "EPERM")) throw err;
	}
}

/**
 * Walks every path component from the filesystem root down, each anchored
 * through the previous component's pinned fd: names are read exactly once,
 * so a symlink swapped into `.gradle` or `.m2` between two syscalls can no
 * longer redirect the root daemon's writes — or, on the delete paths, its
 * unlinks — outside the home (OTTR-1640). With `create`, missing components
 * are made inside their pinned parent (one level at a time, never
 * recursive) and handed to the owner. The returned fd is the caller's to
 * close. A symlink or non-dir at any level returns null, which makes every
 * home-touching operation refuse rather than follow: paths that
 * legitimately live behind a daemon-made link (the merge preparation's
 * gradle state dir) are passed in resolved form by their caller.
 */
function resolveRealDirFd(
	path: string,
	owner: { uid: number; gid: number } | undefined,
	create: boolean,
): number | null {
	if (!path.startsWith("/")) return null;
	let fd: number;
	try {
		fd = openSync("/", PIN_DIR_FLAGS);
	} catch (err) {
		if (
			isErrno(err, "ENOENT") ||
			isErrno(err, "ELOOP") ||
			isErrno(err, "ENOTDIR")
		)
			return null;
		throw err;
	}
	try {
		const rootSt = fstatSync(fd);
		if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
			closeSync(fd);
			return null;
		}
		for (const part of path.split("/")) {
			if (part === "") continue;
			let pinned = pinChildDir(fd, part);
			if (pinned === "missing" && create)
				pinned = mkdirChildDir(fd, part, owner);
			if (pinned === null || pinned === "missing") {
				closeSync(fd);
				return null;
			}
			closeSync(fd);
			fd = pinned.fd;
		}
		return fd;
	} catch (err) {
		closeSync(fd);
		throw err;
	}
}

/** Pinned fd of an existing real-dir chain; creation never runs here (the
 * delete paths). */
function realDirChainFd(path: string): number | null {
	return resolveRealDirFd(path, undefined, false);
}

/** Pinned fd of the chain, created when missing. */
function ensureRealDirFd(
	path: string,
	owner: { uid: number; gid: number } | undefined,
): number | null {
	return resolveRealDirFd(path, owner, true);
}

function gradleInitForeignAt(initFd: number): boolean {
	let entries: string[];
	try {
		entries = readdirSync(viaFd(initFd));
	} catch (err) {
		if (isErrno(err, "ENOENT")) return false;
		throw err;
	}
	for (const entry of entries) {
		if (!entry.endsWith(".gradle") && !entry.endsWith(".gradle.kts")) continue;
		if (entry !== GRADLE_INIT_SCRIPT_NAME) return true;
		// Look before the open: a directory, socket, FIFO or symlink at
		// our filename is a foreign entry whatever its mode — never
		// rewritten on the up path, never deleted on the down path.
		const est = lstatSync(`${viaFd(initFd)}/${entry}`, {
			throwIfNoEntry: false,
		});
		if (est === undefined) continue;
		if (!est.isFile()) return true;
		// Our filename with foreign content belongs to the operator: the
		// same rule for a regular file the wiring cannot read.
		const content = safeReadTextAt(initFd, entry);
		if (content === null || !content.includes(MANAGED_MARKER)) return true;
	}
	return false;
}

/**
 * npm/bun trust: one turn-home CA copy for NODE_EXTRA_CA_CERTS, a managed
 * block in the system bundle for bun and every other OpenSSL consumer, and
 * the hosts pin. A foreign NODE_EXTRA_CA_CERTS is merged into the per-turn
 * CA file, never replaced: the operator's CA keeps trusting whatever it
 * trusted before. Every failure on this path leaves the pin unwritten (the
 * hosts block is stripped), so a half wiring degrades to today's behavior.
 */
function wireNpm(
	npmAddr: string | null,
	caPath: string,
	home: string,
	owner: { uid: number; gid: number } | undefined,
	hostsPath: string,
	systemCaPath: string,
	env: Record<string, string | undefined>,
	trustedCa: string | undefined,
): boolean {
	const { text: hostsWithoutBlock, hadBlock } = stripManagedBlock(
		readBytesOrNull(hostsPath) ?? Buffer.alloc(0),
		HOSTS_BEGIN,
		HOSTS_END,
	);
	// A hosts file this process cannot write (a non-root daemon) leaves npm
	// unwired — the same degradation as a failed probe, never a broken turn.
	const writeHosts = (text: Buffer): boolean => {
		try {
			writeFileSync(hostsPath, text);
			return true;
		} catch (err) {
			if (!isErrno(err, "EACCES")) throw err;
			return false;
		}
	};
	// Every refusal below degrades to today's behavior: drop our pin and our
	// bundle block so nothing half-wired stays behind.
	const refuse = (): false => {
		if (hadBlock) writeHosts(hostsWithoutBlock);
		stripSystemCaBlock(systemCaPath);
		return false;
	};
	if (npmAddr === null || !existsSync(caPath)) {
		// Mirror down (or the one-off has not run): drop our pin and our
		// bundle block so the public registry and the plain CAs answer again.
		return refuse();
	}
	// The CA file belongs to the board (the one-off mirror run wrote it
	// under the data dir), not to a turn: the by-name O_NOFOLLOW read is
	// the same trust as main, and a relative or symlinked OTTR_DATA_DIR
	// keeps wiring npm.
	const caText = safeReadText(caPath);
	if (caText === null || !caText.includes("BEGIN CERTIFICATE")) return refuse();
	if (trustedCa !== undefined && caText !== trustedCa) {
		// The write-point trust check: the caller's gate read the file before
		// the npm probe awaited, and a rotation that landed in between must
		// not reach the pin. Drop pin and bundle block so every consumer
		// keeps the plain registries, exactly like a failed probe.
		return refuse();
	}
	// System bundle first: with the pin later in this function, a failure
	// between the two leaves only extra trust and no interception.
	writeSystemCaBlock(caText, systemCaPath);
	const caEnvPath = installTurnCa(home, owner, caText, env.NODE_EXTRA_CA_CERTS);
	if (caEnvPath === null) return refuse();
	env.NODE_EXTRA_CA_CERTS = caEnvPath;
	const pin = Buffer.from(
		`${HOSTS_BEGIN}\n${npmAddr} ${MIRROR_NPM_HOSTNAME}\n${HOSTS_END}\n`,
	);
	if (!writeHosts(Buffer.concat([hostsWithoutBlock, pin]))) return false;
	return true;
}

/**
 * Removes the managed hosts pin, best effort: the merge preparation calls it
 * when the last pinned merge turn on the container ends, so between merges
 * the daemon resolves the public registry directly again. EACCES leaves the
 * pin in place (the daemon boot-trusts the mirror CA, so a lingering pin
 * still serves it through verdaccio); any other write error throws.
 */
export function stripHostsPin(hostsPath: string): void {
	const raw = readBytesOrNull(hostsPath);
	if (raw === null) return;
	const { text, hadBlock } = stripManagedBlock(raw, HOSTS_BEGIN, HOSTS_END);
	if (!hadBlock) return;
	try {
		writeFileSync(hostsPath, text);
	} catch (err) {
		if (!isErrno(err, "EACCES")) throw err;
	}
}

/**
 * The mirror CA into the system bundle as a managed block: every consumer
 * that reads the OpenSSL default store after this write trusts the mirror —
 * fresh turn processes do, and a daemon that booted with the mirror CA in
 * NODE_EXTRA_CA_CERTS (the compose server, docs/specs/package-mirror.md)
 * keeps that trust across bundle writes. A daemon that booted before the
 * block never sees it here: bun loads its trust store once at boot
 * (measured on 1.4.5), which is why the server pins only under the
 * boot-trust gate and strips the pin again between merge turns.
 * A bundle this process cannot write is skipped, not fatal: the env still
 * covers npm and bun, and everything else keeps the plain registries.
 */
function writeSystemCaBlock(caText: string, bundlePath: string): void {
	const raw = readBytesOrNull(bundlePath);
	if (raw === null) return;
	const { text } = stripManagedBlock(raw, SYSTEM_CA_BEGIN, SYSTEM_CA_END);
	try {
		writeFileSync(
			bundlePath,
			Buffer.concat([
				text,
				Buffer.from(
					`${SYSTEM_CA_BEGIN}\n${caText.trimEnd()}\n${SYSTEM_CA_END}\n`,
				),
			]),
		);
	} catch (err) {
		if (!isErrno(err, "EACCES")) throw err;
	}
}

function stripSystemCaBlock(bundlePath: string): void {
	const raw = readBytesOrNull(bundlePath);
	if (raw === null) return;
	const { text, hadBlock } = stripManagedBlock(
		raw,
		SYSTEM_CA_BEGIN,
		SYSTEM_CA_END,
	);
	if (!hadBlock) return;
	try {
		writeFileSync(bundlePath, text);
	} catch (err) {
		if (!isErrno(err, "EACCES")) throw err;
	}
}

/**
 * The per-turn CA material under the turn home: one PEM file that holds the
 * mirror CA, plus the foreign NODE_EXTRA_CA_CERTS material when the turn
 * carries it. omp's TLS resolver reads NODE_EXTRA_CA_CERTS with
 * fs.readFileSync, so the wired value must be a regular file — a directory
 * throws EISDIR there (OTTR-1508). The copy is uid-owned, so a turn can
 * swap its own CA — that reaches only this turn's own fetches; the pin and
 * the source CA are re-derived from root-owned state at every turn start.
 */
function installTurnCa(
	home: string,
	owner: { uid: number; gid: number } | undefined,
	caText: string,
	foreign: string | undefined,
): string | null {
	const base = join(home, TURN_CA_DIRNAME);
	const file = join(base, "ca.pem");
	const baseFd = ensureRealDirFd(base, owner);
	if (baseFd === null) return null;
	try {
		let data: string | Buffer = caText;
		if (foreign !== undefined && foreign !== "") {
			// The merge runs only after the CA dir is pinned; its refusal
			// still closes the descriptor below.
			const merged = mergedCaBuffer(caText, foreign);
			if (merged === null) return null;
			data = merged;
		}
		if (!safeWriteFileAt(baseFd, "ca.pem", data, 0o644, owner)) return null;
		return file;
	} finally {
		closeSync(baseFd);
	}
}

/**
 * One PEM buffer that holds the mirror CA and the operator's CA material:
 * one file, or the regular files of one directory in sorted name order
 * (readdir order is not deterministic), each pair of parts separated by a
 * newline. A foreign value that names nothing readable refuses the merge —
 * without it the clients would trust less than before, so the mirror stays
 * off for npm instead. Non-regular entries (symlinks, fifos) in a foreign
 * directory stay out of the merge.
 */
function mergedCaBuffer(caText: string, foreign: string): Buffer | null {
	const st = lstatOf(foreign);
	if (st === undefined || st.isSymbolicLink()) return null;
	let paths: string[];
	if (st.isDirectory()) {
		paths = readdirSync(foreign)
			.sort()
			.map((entry) => join(foreign, entry))
			.filter((path) => {
				const es = lstatOf(path);
				return es !== undefined && !es.isSymbolicLink() && es.isFile();
			});
	} else if (st.isFile()) {
		paths = [foreign];
	} else {
		return null;
	}
	const parts: Buffer[] = [Buffer.from(caText, "utf8")];
	for (const path of paths) {
		const text = readFileSync(path);
		if (parts.at(-1)!.at(-1) !== 0x0a) parts.push(Buffer.from("\n"));
		parts.push(text);
	}
	return Buffer.concat(parts);
}

/**
 * Gradle init script: foreign scripts win, and the managed filename counts
 * as foreign unless its content carries the marker, so an operator file with
 * that name is neither rewritten nor deleted. The init dir honors
 * GRADLE_USER_HOME (the merge turns point it at the runtime home) and every
 * dir or file the wiring creates is handed to the turn uid, so Gradle can
 * create its caches beside the script.
 */
function wireGradle(
	home: string,
	owner: { uid: number; gid: number } | undefined,
	env: Record<string, string | undefined>,
	gradleHomeOverride: string | undefined,
	mavenUp: boolean,
): boolean {
	// A trusted gradle home (the merge preparation's state dir) wins: it is a
	// real daemon dir, so no link in the home is ever consulted. Otherwise the
	// effective gradle home is GRADLE_USER_HOME or the turn home's .gradle.
	const gradleHome =
		gradleHomeOverride !== undefined && gradleHomeOverride !== ""
			? gradleHomeOverride
			: typeof env.GRADLE_USER_HOME === "string" && env.GRADLE_USER_HOME !== ""
				? env.GRADLE_USER_HOME
				: join(home, ".gradle");
	const initD = join(gradleHome, "init.d");
	if (!mavenUp) {
		// The delete path resolves only real directories: a planted
		// `.gradle -> /somewhere` never turns the unlink against another path.
		const initFd = realDirChainFd(initD);
		if (initFd === null) return false;
		try {
			unlinkManagedFileAt(initFd, GRADLE_INIT_SCRIPT_NAME);
		} finally {
			closeSync(initFd);
		}
		return false;
	}
	const initFd = ensureRealDirFd(initD, owner);
	if (initFd === null) return false;
	try {
		if (gradleInitForeignAt(initFd)) return false;
		return safeWriteFileAt(
			initFd,
			GRADLE_INIT_SCRIPT_NAME,
			GRADLE_INIT_SCRIPT,
			0o644,
			owner,
		);
	} finally {
		closeSync(initFd);
	}
}

/**
 * Maven settings.xml: written only when nothing — a file, a directory, or a
 * dangling symlink — occupies the name, so the root daemon never creates a
 * target behind a planted link. Removal checks the marker through an
 * O_NOFOLLOW read and only unlinks a regular file we wrote.
 */
function wireMaven(
	home: string,
	owner: { uid: number; gid: number } | undefined,
	mavenUp: boolean,
): boolean {
	const m2Dir = join(home, ".m2");
	if (!mavenUp) {
		// Same parent-chain rule as the Gradle delete: a planted `.m2`
		// symlink must not turn the unlink against another path.
		const m2Fd = realDirChainFd(m2Dir);
		if (m2Fd === null) return false;
		try {
			unlinkManagedFileAt(m2Fd, "settings.xml");
		} finally {
			closeSync(m2Fd);
		}
		return false;
	}
	const m2Fd = ensureRealDirFd(m2Dir, owner);
	if (m2Fd === null) return false;
	try {
		if (nameOccupied(m2Fd, "settings.xml")) return false;
		return safeWriteFileAt(
			m2Fd,
			"settings.xml",
			MAVEN_SETTINGS_XML,
			0o644,
			owner,
		);
	} finally {
		closeSync(m2Fd);
	}
}

/**
 * Turn-start mirror wiring (docs/specs/package-mirror.md): probe first, wire
 * only what answers. With the mirror profile off both probes fail and the
 * wiring is a byte-level no-op. Write failures propagate and fail the turn;
 * removal races (ENOENT) are tolerated. Everything the wiring writes under
 * the home goes through fd-anchored walks — every component pinned through
 * the previous fd, writes and reads O_NOFOLLOW — so a planted symlink or a
 * swap landing mid-wiring can never turn the root daemon's write or delete
 * against another path (OTTR-1640).
 */
export async function applyMirrorWiring(
	opts: MirrorWiringOptions,
): Promise<{ wired: string[] }> {
	const probe = opts.probe ?? probeOverride ?? defaultProbe;
	// The negative cache rides only the hooks' path (no injected probe, no test override).
	const caching = opts.probe === undefined && probeOverride === null;
	const timeoutMs = opts.probeTimeoutMs ?? 750;
	// A `false` hosts path (the server container) disables the npm side
	// entirely: no pin, no bundle write, no env, no CA copy — the hosts file,
	// the system CA bundle and the env of a long-lived daemon stay untouched
	// (bun loads its trust store once at boot, so a container-wide pin there
	// could outrun the daemon's trust).
	const hostsDisabled = opts.hostsPath === false;
	const hostsPath: string =
		typeof opts.hostsPath === "string" ? opts.hostsPath : "/etc/hosts";
	const systemCaPath =
		opts.systemCaPath ?? "/etc/ssl/certs/ca-certificates.crt";
	const homeSt = lstatOf(opts.home);
	const owner =
		opts.ids ??
		(homeSt !== undefined ? { uid: homeSt.uid, gid: homeSt.gid } : undefined);

	const wired: string[] = [];
	if (!hostsDisabled) {
		const npmAddr = await probeService("npm", caching, probe, timeoutMs);
		if (
			wireNpm(
				npmAddr,
				mirrorCaPath(opts.dataDir),
				opts.home,
				owner,
				hostsPath!,
				systemCaPath,
				opts.env,
				opts.trustedCaBytes,
			)
		)
			wired.push("npm");
	}

	// Maven and Gradle: one probe for both; wiring lands only when reposilite answers.
	const mavenAddr = await probeService("maven", caching, probe, timeoutMs);
	const mavenUp = mavenAddr !== null;
	if (wireGradle(opts.home, owner, opts.env, opts.gradleHome, mavenUp))
		wired.push("gradle");
	if (wireMaven(opts.home, owner, mavenUp)) wired.push("maven");

	return { wired };
}

/** One service probe with the hooks' negative cache (see NEGATIVE_TTL_MS). */
async function probeService(
	service: "npm" | "maven",
	caching: boolean,
	probe: MirrorProbe,
	timeoutMs: number,
): Promise<string | null> {
	if (caching && Date.now() < negativeUntil[service]) return null;
	const host = service === "npm" ? MIRROR_NPM_SERVICE : MAVEN_SERVICE;
	const port = service === "npm" ? MIRROR_NPM_PORT : MAVEN_PORT;
	const address = await probe(host, port, timeoutMs);
	if (caching)
		negativeUntil[service] =
			address === null ? Date.now() + NEGATIVE_TTL_MS : 0;
	return address;
}

// The boot snapshot initializes at module evaluation, not at a call site:
// ES module semantics evaluate this whole file — every const included,
// which is why this runs at the bottom — before any importer's body, the
// server's boot statements included. This is the one capture per process:
// first capture wins, and no later call can re-arm the gate with bytes the
// daemon never trusted.
snapshotBootMirrorCa();

import { promises as dnsPromises } from "node:dns";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { createConnection } from "node:net";
import { dirname, join } from "node:path";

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

/** Content marker of every mirror-managed file; removal checks it before deleting. */
const MANAGED_MARKER = "ottr-mirror managed file";
const GRADLE_INIT_SCRIPT_NAME = "zz-ottr-mirror.gradle";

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
 * injected probes bypass it entirely. A service that failed to resolve is
 * treated as down for NEGATIVE_TTL_MS, so fixture-heavy suite runs pay one
 * lookup per service per minute instead of one per turn. Positives are never
 * cached: every wired turn re-resolves the IP fresh.
 */
const NEGATIVE_TTL_MS = 60_000;
const negativeUntil: { npm: number; maven: number } = { npm: 0, maven: 0 };

/** Test seam: clears the negative-result cache (src/mirror.test.ts). */
export function resetMirrorProbeCache(): void {
	negativeUntil.npm = 0;
	negativeUntil.maven = 0;
}

/**
 * One service probe. On the hooks' path (caching) a miss is remembered for
 * NEGATIVE_TTL_MS and served without probing; positives clear the entry, so
 * every wired turn re-resolves the IP fresh. Injected probes bypass the cache.
 */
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

export interface MirrorWiringOptions {
	/** The turn's effective HOME (turn home). */
	home: string;
	/** Mutated in place; NODE_EXTRA_CA_CERTS is the only key the wiring sets. */
	env: Record<string, string | undefined>;
	hostsPath?: string;
	/** Overrides OTTR_DATA_DIR for the CA path (tests). */
	dataDir?: string;
	probeTimeoutMs?: number;
	probe?: MirrorProbe;
}

const GRADLE_INIT_SCRIPT = `// ${MANAGED_MARKER} (docs/specs/package-mirror.md); rewritten per turn, deleted when the mirror is down.
allprojects {
    buildscript {
        repositories {
            maven { url '${MAVEN_MIRROR_URL}' }
        }
    }
    repositories {
        maven { url '${MAVEN_MIRROR_URL}' }
    }
}
beforeSettings { settings ->
    settings.pluginManagement {
        repositories {
            maven { url '${MAVEN_MIRROR_URL}' }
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

/**
 * Cuts the managed block, keeping every other byte. A HOSTS_BEGIN without a
 * HOSTS_END (a truncated earlier write) removes to the end of the file.
 */
function stripManagedBlock(raw: Buffer): { text: Buffer; hadBlock: boolean } {
	const begin = raw.indexOf(Buffer.from(HOSTS_BEGIN));
	if (begin < 0) return { text: raw, hadBlock: false };
	const endMarker = raw.indexOf(Buffer.from(HOSTS_END), begin);
	let end = raw.length;
	if (endMarker >= 0) {
		end = endMarker + HOSTS_END.length;
		if (raw[end] === 0x0a) end += 1;
	}
	return {
		text: Buffer.concat([raw.subarray(0, begin), raw.subarray(end)]),
		hadBlock: true,
	};
}

function readHostsBytes(path: string): Buffer {
	try {
		return readFileSync(path);
	} catch (err) {
		if (isErrno(err, "ENOENT")) return Buffer.alloc(0);
		throw err;
	}
}

/** True when init.d holds no script we do not own; an unlistable init.d skips the wiring. */
function gradleInitForeign(initD: string): boolean {
	let entries: string[];
	try {
		entries = readdirSync(initD);
	} catch (err) {
		return !isErrno(err, "ENOENT");
	}
	return entries.some(
		(entry) =>
			entry !== GRADLE_INIT_SCRIPT_NAME &&
			(entry.endsWith(".gradle") || entry.endsWith(".gradle.kts")),
	);
}

/**
 * npm/bun pin: pin the public hostname only when the mirror answers AND its
 * CA is installed — a reachable mirror without the CA would fail TLS for every
 * client, so it must not be pinned. Mirror down or CA missing: drop our pin so
 * the public registry answers again. Returns true when the pin was applied.
 */
function wireNpm(
	npmAddr: string | null,
	caPath: string,
	hostsPath: string,
	env: Record<string, string | undefined>,
): boolean {
	const { text: hostsWithoutBlock, hadBlock } = stripManagedBlock(
		readHostsBytes(hostsPath),
	);
	if (npmAddr !== null && existsSync(caPath)) {
		const pin = Buffer.from(
			`${HOSTS_BEGIN}\n${npmAddr} ${MIRROR_NPM_HOSTNAME}\n${HOSTS_END}\n`,
		);
		writeFileSync(hostsPath, Buffer.concat([hostsWithoutBlock, pin]));
		env.NODE_EXTRA_CA_CERTS = caPath;
		return true;
	}
	if (hadBlock) writeFileSync(hostsPath, hostsWithoutBlock);
	return false;
}

/** Gradle init script: foreign scripts win, so a foreign one skips everything. */
function wireGradle(
	initD: string,
	initScript: string,
	mavenUp: boolean,
): boolean {
	if (mavenUp) {
		if (gradleInitForeign(initD)) return false;
		mkdirSync(initD, { recursive: true, mode: 0o755 });
		writeFileSync(initScript, GRADLE_INIT_SCRIPT, { mode: 0o644 });
		return true;
	}
	try {
		unlinkSync(initScript);
	} catch (err) {
		if (!isErrno(err, "ENOENT")) throw err;
	}
	return false;
}

/** Maven settings.xml: written only when absent; a foreign file always wins. */
function wireMaven(settingsXml: string, mavenUp: boolean): boolean {
	if (mavenUp) {
		if (existsSync(settingsXml)) return false;
		mkdirSync(dirname(settingsXml), { recursive: true, mode: 0o755 });
		writeFileSync(settingsXml, MAVEN_SETTINGS_XML, { mode: 0o644 });
		return true;
	}
	// Only a file we wrote carries the marker; a foreign settings.xml stays.
	try {
		if (readFileSync(settingsXml, "utf8").includes(MANAGED_MARKER))
			unlinkSync(settingsXml);
	} catch (err) {
		if (!isErrno(err, "ENOENT")) throw err;
	}
	return false;
}

/**
 * Turn-start mirror wiring (docs/specs/package-mirror.md): probe first, wire
 * only what answers. With the mirror profile off both probes fail and the
 * wiring is a byte-level no-op. Write failures propagate and fail the turn;
 * removal races (ENOENT) are tolerated.
 */
export async function applyMirrorWiring(
	opts: MirrorWiringOptions,
): Promise<{ wired: string[] }> {
	const probe = opts.probe ?? defaultProbe;
	// The negative cache rides only the hooks' path (no injected probe).
	const caching = opts.probe === undefined;
	const timeoutMs = opts.probeTimeoutMs ?? 750;
	const hostsPath = opts.hostsPath ?? "/etc/hosts";

	const wired: string[] = [];
	const npmAddr = await probeService("npm", caching, probe, timeoutMs);
	if (wireNpm(npmAddr, mirrorCaPath(opts.dataDir), hostsPath, opts.env))
		wired.push("npm");

	// Maven and Gradle: one probe for both; wiring lands only when reposilite answers.
	const mavenAddr = await probeService("maven", caching, probe, timeoutMs);
	const mavenUp = mavenAddr !== null;
	const initD = join(opts.home, ".gradle", "init.d");
	if (wireGradle(initD, join(initD, GRADLE_INIT_SCRIPT_NAME), mavenUp))
		wired.push("gradle");
	if (wireMaven(join(opts.home, ".m2", "settings.xml"), mavenUp))
		wired.push("maven");

	return { wired };
}

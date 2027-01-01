import { afterAll, describe, expect, mock, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import * as nodeFs from "node:fs";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { type AddressInfo, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type * as mirrorModule from "./mirror.ts";
import {
	applyMirrorWiring,
	defaultProbe,
	HOSTS_BEGIN,
	HOSTS_END,
	MAVEN_MIRROR_URL,
	MAVEN_SERVICE,
	MIRROR_NPM_HOSTNAME,
	MIRROR_NPM_SERVICE,
	type MirrorProbe,
	mirrorCaPath,
	resetMirrorProbeCache,
	SYSTEM_CA_BEGIN,
	SYSTEM_CA_END,
	setMirrorProbeForTests,
} from "./mirror.ts";

const dirs: string[] = [];
const servers: Server[] = [];
const socketListeners: { stop(force: boolean): void }[] = [];
afterAll(() => {
	for (const server of servers) server.close();
	// stop(true) unlinks the socket file; it must run before the fixture
	// dirs go away.
	for (const listener of socketListeners) listener.stop(true);
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function freshDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), `ottr-mirror-${prefix}-`));
	dirs.push(dir);
	return dir;
}

/** A live TCP listener on 127.0.0.1; closed when the suite ends. */
async function listenOnEphemeralPort(): Promise<number> {
	const server = createServer((socket) => socket.destroy());
	const listening = Promise.withResolvers<void>();
	server.listen(0, "127.0.0.1", listening.resolve);
	await listening.promise;
	servers.push(server);
	return (server.address() as AddressInfo).port;
}

/** A port that just stopped listening: the next connect gets a real refusal. */
async function releasedPort(): Promise<number> {
	const port = await listenOnEphemeralPort();
	const server = servers.pop();
	if (!server) throw new Error("no live server to release");
	const closed = Promise.withResolvers<void>();
	server.close(() => closed.resolve());
	await closed.promise;
	return port;
}

/** The real default probe, retargeted from the compose service names to local ports. */
function localProbe(npmPort: number, mavenPort: number): MirrorProbe {
	return (host, port, timeoutMs) => {
		const mappedPort =
			host === MIRROR_NPM_SERVICE
				? npmPort
				: host === MAVEN_SERVICE
					? mavenPort
					: port;
		return defaultProbe("127.0.0.1", mappedPort, timeoutMs);
	};
}

const FIXTURE_CA = `-----BEGIN CERTIFICATE-----
Zml4dHVyZSBjYSBieXRlcw==
-----END CERTIFICATE-----
`;

function writeCa(dataDir: string): string {
	const caPath = mirrorCaPath(dataDir);
	mkdirSync(dirname(caPath), { recursive: true });
	writeFileSync(caPath, FIXTURE_CA);
	return caPath;
}

function writeBundle(dir: string): string {
	const path = join(dir, "ca-certificates.crt");
	writeFileSync(path, "EXISTING SYSTEM ROOT\n");
	return path;
}

async function wiring(opts: {
	home: string;
	hostsPath: string;
	dataDir: string;
	systemCaPath?: string;
	npmPort: number;
	mavenPort: number;
	env?: Record<string, string | undefined>;
	hosts?: boolean;
	trustedCaBytes?: string;
}): Promise<{ wired: string[]; env: Record<string, string | undefined> }> {
	const env: Record<string, string | undefined> = opts.env ?? {};
	const result = await applyMirrorWiring({
		home: opts.home,
		env,
		hostsPath: opts.hosts === false ? false : opts.hostsPath,
		dataDir: opts.dataDir,
		trustedCaBytes: opts.trustedCaBytes,
		// A temp bundle unless the test brings one: the real system bundle
		// belongs to this container, never to a fixture.
		systemCaPath:
			opts.systemCaPath ?? join(freshDir("bundle"), "ca-bundle.crt"),
		probe: localProbe(opts.npmPort, opts.mavenPort),
		probeTimeoutMs: 500,
	});
	return { wired: result.wired, env };
}

const FOREIGN_HOSTS = "127.0.0.1 localhost\n::1 localhost ip6-localhost\n";
const STALE_PIN = `${HOSTS_BEGIN}\n10.53.0.9 ${MIRROR_NPM_HOSTNAME}\n${HOSTS_END}\n`;
const FRESH_PIN_LINE = `127.0.0.1 ${MIRROR_NPM_HOSTNAME}`;
const GRADLE_SCRIPT = join(".gradle", "init.d", "zz-ottr-mirror.gradle");
const MANAGED_MARKER = "ottr-mirror managed file";

/** Snapshot of the real node:fs namespace; the mock restore rule (OTTR-1399)
 *  needs it, and the wrappers below must call the real chowns. */
const realFs = { ...nodeFs };

/** A FIFO the turn uid can plant in its own home (OTTR-1607 hung on one). */
function mkfifo(path: string): void {
	const r = spawnSync("mkfifo", [path]);
	if (r.status !== 0) throw new Error(`mkfifo failed: ${r.stderr.toString()}`);
}

const fifoTest =
	process.platform === "linux" &&
	spawnSync("sh", ["-c", "command -v mkfifo"]).status === 0
		? test
		: test.skip;

/** A real Unix socket file at `path`, held bound until the suite's end
 * (stopping the listener unlinks the file, so it must stay open while the
 * wiring runs against it). Every open(2) on the socket answers ENXIO.
 * Bun's node:net listen(path) does not create socket files (Bun 1.4.5),
 * so this uses Bun.listen's unix option directly. */
function plantSocket(path: string): void {
	socketListeners.push(
		Bun.listen({
			unix: path,
			socket: { data() {} },
		}),
	);
}

describe("defaultProbe", () => {
	test("resolves the address of a live listener", async () => {
		const port = await listenOnEphemeralPort();
		expect(await defaultProbe("127.0.0.1", port, 500)).toBe("127.0.0.1");
	});

	test("returns null for a closed port without throwing", async () => {
		const port = await releasedPort();
		expect(await defaultProbe("127.0.0.1", port, 500)).toBeNull();
	});

	test("returns null for a name DNS cannot resolve", async () => {
		expect(await defaultProbe("ottr..invalid-host", 443, 300)).toBeNull();
	});

	test("caps the lookup at the probe timeout on unresolvable names", async () => {
		const started = Date.now();
		const result = await defaultProbe("ottr..invalid-host", 443, 100);
		const elapsed = Date.now() - started;
		expect(result).toBeNull();
		expect(elapsed).toBeLessThan(5000);
	});
});

describe("negative result cache", () => {
	test("the default-probe path probes once per service, injected probes bypass it", async () => {
		const home = freshDir("cache-neg");
		const hostsPath = join(home, "etc-hosts");
		const dataDir = freshDir("cache-neg-data");
		writeFileSync(hostsPath, FOREIGN_HOSTS);
		try {
			const first = await applyMirrorWiring({
				home,
				env: {},
				hostsPath,
				dataDir,
			});
			expect(first.wired).toEqual([]);

			const secondStart = Date.now();
			const second = await applyMirrorWiring({
				home,
				env: {},
				hostsPath,
				dataDir,
			});
			const secondElapsed = Date.now() - secondStart;
			expect(second.wired).toEqual([]);
			expect(secondElapsed).toBeLessThan(1500);
			expect(readFileSync(hostsPath, "utf8")).toBe(FOREIGN_HOSTS);
		} finally {
			resetMirrorProbeCache();
		}
	});

	test("the test override bypasses the cache like an injected probe", async () => {
		const port = await listenOnEphemeralPort();
		const mavenPort = await listenOnEphemeralPort();
		const home = freshDir("cache-override");
		const hostsPath = join(home, "etc-hosts");
		const dataDir = freshDir("cache-override-data");
		writeCa(dataDir);
		writeFileSync(hostsPath, FOREIGN_HOSTS);
		setMirrorProbeForTests(localProbe(port, mavenPort));
		try {
			const up = await applyMirrorWiring({ home, env: {}, hostsPath, dataDir });
			expect(up.wired).toContain("npm");
			const down = await applyMirrorWiring({
				home,
				env: {},
				hostsPath,
				dataDir: freshDir("cache-override-empty"),
			});
			// npm unwires (the empty data dir holds no CA); the maven listener
			// is still up, so gradle re-wires while the settings.xml already
			// on disk stays (idempotent, so maven is not reported again).
			expect(down.wired).toEqual(["gradle"]);
			expect(readFileSync(hostsPath, "utf8")).toBe(FOREIGN_HOSTS);
		} finally {
			setMirrorProbeForTests(null);
			resetMirrorProbeCache();
		}
	});
});

describe("npm wiring", () => {
	test("up: pin, system bundle block, and the turn CA copy the env names", async () => {
		const home = freshDir("npm-up-home");
		const hostsPath = join(home, "etc-hosts");
		const dataDir = freshDir("npm-up-data");
		writeCa(dataDir);
		const bundle = writeBundle(freshDir("npm-up-bundle"));
		writeFileSync(hostsPath, FOREIGN_HOSTS);
		const npmPort = await listenOnEphemeralPort();
		const mavenPort = await listenOnEphemeralPort();

		const { wired, env } = await wiring({
			home,
			hostsPath,
			dataDir,
			systemCaPath: bundle,
			npmPort,
			mavenPort,
		});

		expect(wired).toContain("npm");
		const hosts = readFileSync(hostsPath, "utf8");
		expect(hosts).toContain(HOSTS_BEGIN);
		expect(hosts).toContain(FRESH_PIN_LINE);
		expect(hosts.startsWith(FOREIGN_HOSTS)).toBe(true);
		const bundleText = readFileSync(bundle, "utf8");
		expect(bundleText.startsWith("EXISTING SYSTEM ROOT\n")).toBe(true);
		expect(bundleText).toContain(SYSTEM_CA_BEGIN);
		expect(bundleText).toContain(FIXTURE_CA.trim());
		expect(bundleText).toContain(SYSTEM_CA_END);
		const caCopy = join(home, ".ottr-mirror", "ca.pem");
		expect(env.NODE_EXTRA_CA_CERTS).toBe(caCopy);
		expect(readFileSync(caCopy, "utf8")).toContain("BEGIN CERTIFICATE");
	});

	test("down: pin and bundle block stripped, foreign bytes and env preserved", async () => {
		const home = freshDir("npm-down-home");
		const hostsPath = join(home, "etc-hosts");
		const dataDir = freshDir("npm-down-data");
		const bundle = writeBundle(freshDir("npm-down-bundle"));
		const pinned = `${FOREIGN_HOSTS}${STALE_PIN}`;
		writeFileSync(hostsPath, pinned);
		const before = readFileSync(bundle, "utf8");
		writeFileSync(
			bundle,
			`${before}${SYSTEM_CA_BEGIN}\nold ca\n${SYSTEM_CA_END}\n`,
		);
		const foreignCa = join(freshDir("npm-down-foreign"), "operator-ca.pem");
		writeFileSync(foreignCa, "OPERATOR CA\n");
		const env = { NODE_EXTRA_CA_CERTS: foreignCa };
		const npmPort = await releasedPort();
		const mavenPort = await releasedPort();

		const { wired } = await wiring({
			home,
			hostsPath,
			dataDir,
			systemCaPath: bundle,
			npmPort,
			mavenPort,
			env,
		});

		expect(wired).toEqual([]);
		// The stale pin and the stale bundle block from an earlier wire are
		// both production-unwired on the down path.
		expect(readFileSync(hostsPath, "utf8")).toBe(FOREIGN_HOSTS);
		expect(readFileSync(bundle, "utf8")).toBe(before);
		expect(env.NODE_EXTRA_CA_CERTS).toBe(foreignCa);
	});

	test("up with a foreign NODE_EXTRA_CA_CERTS: one merged CA file holds both CAs", async () => {
		const home = freshDir("npm-merge-home");
		const hostsPath = join(home, "etc-hosts");
		const dataDir = freshDir("npm-merge-data");
		writeCa(dataDir);
		const bundle = writeBundle(freshDir("npm-merge-bundle"));
		writeFileSync(hostsPath, FOREIGN_HOSTS);
		const foreignCa = join(freshDir("npm-merge-foreign"), "operator-ca.pem");
		writeFileSync(foreignCa, "OPERATOR CA\n");
		const npmPort = await listenOnEphemeralPort();
		const mavenPort = await listenOnEphemeralPort();

		const { wired, env } = await wiring({
			home,
			hostsPath,
			dataDir,
			systemCaPath: bundle,
			npmPort,
			mavenPort,
			env: { NODE_EXTRA_CA_CERTS: foreignCa },
		});

		expect(wired).toContain("npm");
		// omp's TLS resolver reads NODE_EXTRA_CA_CERTS with fs.readFileSync:
		// the wired value must be one regular file, never a directory
		// (OTTR-1508 — a directory threw EISDIR there).
		const caFile = env.NODE_EXTRA_CA_CERTS;
		expect(caFile).toBe(join(home, ".ottr-mirror", "ca.pem"));
		expect(lstatSync(caFile!).isDirectory()).toBe(false);
		const merged = readFileSync(caFile!, "utf8");
		expect(merged).toContain("BEGIN CERTIFICATE");
		expect(merged).toContain("OPERATOR CA");
		// The foreign file the env names keeps its own bytes.
		expect(readFileSync(foreignCa, "utf8")).toBe("OPERATOR CA\n");
	});

	test("up with a foreign NODE_EXTRA_CA_CERTS directory: every regular file's bytes land in the merged file", async () => {
		const home = freshDir("npm-merge-dir-home");
		const hostsPath = join(home, "etc-hosts");
		const dataDir = freshDir("npm-merge-dir-data");
		writeCa(dataDir);
		const bundle = writeBundle(freshDir("npm-merge-dir-bundle"));
		writeFileSync(hostsPath, FOREIGN_HOSTS);
		const foreignDir = freshDir("npm-merge-dir-foreign");
		writeFileSync(join(foreignDir, "a-ca.pem"), "A CA\n");
		writeFileSync(join(foreignDir, "b-ca.pem"), "B CA\n");
		symlinkSync("a-ca.pem", join(foreignDir, "planted-link.pem"));
		const npmPort = await listenOnEphemeralPort();
		const mavenPort = await listenOnEphemeralPort();

		const { wired, env } = await wiring({
			home,
			hostsPath,
			dataDir,
			systemCaPath: bundle,
			npmPort,
			mavenPort,
			env: { NODE_EXTRA_CA_CERTS: foreignDir },
		});

		expect(wired).toContain("npm");
		const caFile = env.NODE_EXTRA_CA_CERTS;
		expect(caFile).toBe(join(home, ".ottr-mirror", "ca.pem"));
		const merged = readFileSync(caFile!, "utf8");
		// Sorted name order, so the bytes do not depend on readdir order.
		expect(merged.indexOf("A CA")).toBeGreaterThanOrEqual(0);
		expect(merged.indexOf("B CA")).toBeGreaterThan(merged.indexOf("A CA"));
		// A symlink inside the foreign directory stays out of the merge: its
		// target's bytes appear once, from the real entry only.
		expect(merged.match(/A CA/g)).toHaveLength(1);
	});

	test("a foreign NODE_EXTRA_CA_CERTS naming nothing readable refuses the wire", async () => {
		const home = freshDir("npm-merge-miss-home");
		const hostsPath = join(home, "etc-hosts");
		const dataDir = freshDir("npm-merge-miss-data");
		writeCa(dataDir);
		const bundle = writeBundle(freshDir("npm-merge-miss-bundle"));
		writeFileSync(hostsPath, FOREIGN_HOSTS);
		const npmPort = await listenOnEphemeralPort();
		const mavenPort = await listenOnEphemeralPort();
		const env = { NODE_EXTRA_CA_CERTS: join(home, "missing-ca.pem") };

		const { wired } = await wiring({
			home,
			hostsPath,
			dataDir,
			systemCaPath: bundle,
			npmPort,
			mavenPort,
			env,
		});

		// npm refuses (the foreign value names nothing); the live maven
		// listener still wires its clients.
		expect(wired).toEqual(["gradle", "maven"]);
		expect(readFileSync(hostsPath, "utf8")).toBe(FOREIGN_HOSTS);
		expect(readFileSync(bundle, "utf8")).not.toContain(SYSTEM_CA_BEGIN);
		expect(env.NODE_EXTRA_CA_CERTS).toBe(join(home, "missing-ca.pem"));
	});

	test("no CA file: mirror up still does not pin", async () => {
		const home = freshDir("npm-noca-home");
		const hostsPath = join(home, "etc-hosts");
		const dataDir = freshDir("npm-noca-data");
		writeFileSync(hostsPath, FOREIGN_HOSTS);
		const npmPort = await listenOnEphemeralPort();
		const mavenPort = await releasedPort();

		const { wired, env } = await wiring({
			home,
			hostsPath,
			dataDir,
			npmPort,
			mavenPort,
		});

		expect(wired).toEqual([]);
		expect(readFileSync(hostsPath, "utf8")).toBe(FOREIGN_HOSTS);
		expect(env.NODE_EXTRA_CA_CERTS).toBeUndefined();
	});
});

describe("gradle init script", () => {
	async function gradleFixture(mavenUp: boolean) {
		const home = freshDir("gradle-home");
		const hostsPath = join(home, "etc-hosts");
		const dataDir = freshDir("gradle-data");
		writeCa(dataDir);
		writeFileSync(hostsPath, FOREIGN_HOSTS);
		const npmPort = await listenOnEphemeralPort();
		const mavenPort = mavenUp
			? await listenOnEphemeralPort()
			: await releasedPort();
		const env: Record<string, string | undefined> = {};
		const wired = await wiring({
			home,
			hostsPath,
			dataDir,
			npmPort,
			mavenPort,
			env,
		});
		return { home, env, wired };
	}

	test("up: the script lands at GRADLE_USER_HOME with the http opt-in", async () => {
		const home = freshDir("gradle-ghome");
		const gradleUserHome = join(freshDir("gradle-ghome-root"), ".gradle");
		const hostsPath = join(home, "etc-hosts");
		const dataDir = freshDir("gradle-gdata");
		writeCa(dataDir);
		writeFileSync(hostsPath, FOREIGN_HOSTS);
		const npmPort = await listenOnEphemeralPort();
		const mavenPort = await listenOnEphemeralPort();

		const { wired } = await wiring({
			home,
			hostsPath,
			dataDir,
			npmPort,
			mavenPort,
			env: { GRADLE_USER_HOME: gradleUserHome },
		});

		expect(wired).toContain("gradle");
		const script = readFileSync(
			join(gradleUserHome, "init.d", "zz-ottr-mirror.gradle"),
			"utf8",
		);
		expect(script).toContain(MANAGED_MARKER);
		expect(script).toContain(MAVEN_MIRROR_URL);
		expect(script).toContain("allowInsecureProtocol = true");
		// Nothing under the bare home: the effective gradle home wins.
		expect(existsSync(join(home, ".gradle", "init.d"))).toBe(false);
	});

	test("up: a foreign init.d script skips the wiring entirely", async () => {
		const { home } = await gradleFixture(true);
		const initD = join(home, ".gradle", "init.d");
		const foreign = join(initD, "operator.gradle");
		writeFileSync(foreign, "// operator's own mirror\n");
		const npmPort = await listenOnEphemeralPort();
		const mavenPort = await listenOnEphemeralPort();

		const { wired: again } = await wiring({
			home,
			hostsPath: join(freshDir("gradle-foreign-hosts"), "etc-hosts"),
			dataDir: freshDir("gradle-name-data"),
			npmPort,
			mavenPort,
		});
		expect(again).not.toContain("gradle");
		expect(readFileSync(foreign, "utf8")).toBe("// operator's own mirror\n");
	});

	test("up: the managed filename with foreign content is never rewritten", async () => {
		const { home } = await gradleFixture(true);
		const initD = join(home, ".gradle", "init.d");
		mkdirSync(initD, { recursive: true });
		const scriptPath = join(initD, "zz-ottr-mirror.gradle");
		writeFileSync(scriptPath, "// operator file, no marker\n");
		const npmPort = await listenOnEphemeralPort();
		const mavenPort = await listenOnEphemeralPort();

		const { wired } = await wiring({
			home,
			hostsPath: join(freshDir("gradle-name-hosts"), "etc-hosts"),
			dataDir: freshDir("gradle-name-data"),
			npmPort,
			mavenPort,
		});

		expect(wired).not.toContain("gradle");
		expect(readFileSync(scriptPath, "utf8")).toBe(
			"// operator file, no marker\n",
		);
	});

	test("down: a managed file is deleted, a foreign one with our name stays", async () => {
		const managedHome = freshDir("gradle-down-managed");
		const foreignHome = freshDir("gradle-down-foreign");
		const npmPort = await releasedPort();
		const mavenPort = await releasedPort();
		const dataDir = freshDir("gradle-down-data");
		writeCa(dataDir);
		const hostsPath = join(dataDir, "etc-hosts");

		mkdirSync(join(managedHome, ".gradle", "init.d"), { recursive: true });
		writeFileSync(join(managedHome, GRADLE_SCRIPT), `// ${MANAGED_MARKER}\n`);
		mkdirSync(join(foreignHome, ".gradle", "init.d"), { recursive: true });
		writeFileSync(
			join(foreignHome, GRADLE_SCRIPT),
			"// operator file, no marker\n",
		);

		const { wired: managedWired } = await wiring({
			home: managedHome,
			hostsPath,
			dataDir,
			npmPort,
			mavenPort,
		});
		const { wired: foreignWired } = await wiring({
			home: foreignHome,
			hostsPath,
			dataDir,
			npmPort,
			mavenPort,
		});

		expect(managedWired).toEqual([]);
		expect(existsSync(join(managedHome, GRADLE_SCRIPT))).toBe(false);
		// The foreign file with our name is never deleted on the down path.
		expect(foreignWired).toEqual([]);
		expect(readFileSync(join(foreignHome, GRADLE_SCRIPT), "utf8")).toBe(
			"// operator file, no marker\n",
		);
	});

	test("a planted .gradle symlink refuses the write and spares the target", async () => {
		const home = freshDir("gradle-symlink-home");
		const outside = freshDir("gradle-symlink-outside");
		const sentinel = join(outside, "sentinel.txt");
		writeFileSync(sentinel, "root sentinel\n");
		symlinkSync(outside, join(home, ".gradle"));
		const npmPort = await listenOnEphemeralPort();
		const mavenPort = await listenOnEphemeralPort();

		const { wired } = await wiring({
			home,
			hostsPath: join(freshDir("gradle-symlink-hosts"), "etc-hosts"),
			dataDir: freshDir("gradle-symlink-data"),
			npmPort,
			mavenPort,
		});

		expect(wired).not.toContain("gradle");
		expect(readFileSync(sentinel, "utf8")).toBe("root sentinel\n");
		expect(readdirSync(outside)).toEqual(["sentinel.txt"]);
	});

	test("down: a planted init-script symlink is never followed", async () => {
		const home = freshDir("gradle-symlink-down");
		const outside = freshDir("gradle-symlink-down-outside");
		const sentinel = join(outside, "sentinel.txt");
		writeFileSync(sentinel, "root sentinel\n");
		mkdirSync(join(home, ".gradle", "init.d"), { recursive: true });
		symlinkSync(sentinel, join(home, GRADLE_SCRIPT));
		const npmPort = await releasedPort();
		const mavenPort = await releasedPort();

		const { wired } = await wiring({
			home,
			hostsPath: join(freshDir("gradle-symlink-down-hosts"), "etc-hosts"),
			dataDir: freshDir("gradle-symlink-down-data"),
			npmPort,
			mavenPort,
		});

		expect(wired).toEqual([]);
		expect(readFileSync(sentinel, "utf8")).toBe("root sentinel\n");
	});
});

describe("maven settings.xml", () => {
	test("up writes ours only into an empty name; a dangling symlink wins", async () => {
		const home = freshDir("maven-up-home");
		const hostsPath = join(home, "etc-hosts");
		const dataDir = freshDir("maven-up-data");
		writeCa(dataDir);
		writeFileSync(hostsPath, FOREIGN_HOSTS);
		const npmPort = await listenOnEphemeralPort();
		const mavenPort = await listenOnEphemeralPort();
		const outside = freshDir("maven-up-outside");
		mkdirSync(join(home, ".m2"), { recursive: true });
		symlinkSync(join(outside, "target.xml"), join(home, ".m2", "settings.xml"));

		const { wired } = await wiring({
			home,
			hostsPath,
			dataDir,
			npmPort,
			mavenPort,
		});

		expect(wired).not.toContain("maven");
		// The dangling link still occupies the name; the daemon created no
		// target behind it.
		expect(readdirSync(outside)).toEqual([]);
	});

	test("empty name: ours lands with the marker and the mirror URL", async () => {
		const home = freshDir("maven-clean-home");
		const npmPort = await listenOnEphemeralPort();
		const mavenPort = await listenOnEphemeralPort();

		const { wired } = await wiring({
			home,
			hostsPath: join(home, "etc-hosts"),
			dataDir: freshDir("maven-clean-data"),
			npmPort,
			mavenPort,
		});

		expect(wired).toContain("maven");
		const settings = readFileSync(join(home, ".m2", "settings.xml"), "utf8");
		expect(settings).toContain(MANAGED_MARKER);
		expect(settings).toContain(MAVEN_MIRROR_URL);
		expect(settings).toContain("<mirrorOf>central</mirrorOf>");
	});
	test("hostsPath false (server container): no pin, no bundle write, no env, no CA copy", async () => {
		// Blockers 2/17 regression: the server's long-lived processes load
		// their trust store once at boot, so the server-side wiring must not
		// touch the hosts file or the system bundle at all.
		const home = freshDir("server-home");
		const hostsPath = join(home, "etc-hosts");
		const dataDir = freshDir("server-data");
		writeCa(dataDir);
		const bundle = writeBundle(freshDir("server-bundle"));
		writeFileSync(hostsPath, FOREIGN_HOSTS);
		const npmPort = await listenOnEphemeralPort();
		const mavenPort = await listenOnEphemeralPort();
		const env: Record<string, string | undefined> = {};

		const { wired } = await wiring({
			home,
			hostsPath,
			dataDir,
			systemCaPath: bundle,
			npmPort,
			mavenPort,
			env,
			hosts: false,
		});

		// npm stays unwired (no pin, no bundle write, no env, no CA copy);
		// the live maven listener still wires Gradle and Maven on the server.
		expect(wired).toEqual(["gradle", "maven"]);
		expect(readFileSync(hostsPath, "utf8")).toBe(FOREIGN_HOSTS);
		expect(readFileSync(bundle, "utf8")).toBe("EXISTING SYSTEM ROOT\n");
		expect(env.NODE_EXTRA_CA_CERTS).toBeUndefined();
		expect(existsSync(join(home, ".ottr-mirror"))).toBe(false);
	});
	test("trustedCaBytes mismatch: no pin, no bundle block, no env, no CA copy", async () => {
		// The write-point trust check: the caller gated on the CA before the
		// probe awaited, and a rotation that landed in between must not reach
		// the pin — wireNpm refuses bytes that differ from the caller's trust.
		const home = freshDir("npm-stale-home");
		const hostsPath = join(home, "etc-hosts");
		const dataDir = freshDir("npm-stale-data");
		writeCa(dataDir);
		const bundle = writeBundle(freshDir("npm-stale-bundle"));
		writeFileSync(hostsPath, FOREIGN_HOSTS);
		const npmPort = await listenOnEphemeralPort();
		const mavenPort = await listenOnEphemeralPort();
		const env: Record<string, string | undefined> = {};
		const { wired } = await wiring({
			home,
			hostsPath,
			dataDir,
			systemCaPath: bundle,
			npmPort,
			mavenPort,
			env,
			trustedCaBytes:
				"-----BEGIN CERTIFICATE-----\nb2xkIGNhIGJ5dGVz\n-----END CERTIFICATE-----\n",
		});
		expect(wired).toEqual(["gradle", "maven"]);
		expect(readFileSync(hostsPath, "utf8")).toBe(FOREIGN_HOSTS);
		expect(readFileSync(bundle, "utf8")).toBe("EXISTING SYSTEM ROOT\n");
		expect(env.NODE_EXTRA_CA_CERTS).toBeUndefined();
		expect(existsSync(join(home, ".ottr-mirror"))).toBe(false);
	});
});

describe("planted-symlink deletes", () => {
	test("down: a planted .gradle symlink cannot redirect the delete", async () => {
		// Blocker 15: the delete path once validated only the final component,
		// so a marker-bearing sentinel behind a planted `.gradle -> /somewhere`
		// was unlinked outside the home.
		const home = freshDir("gradle-del-symlink-home");
		const outside = freshDir("gradle-del-symlink-outside");
		const protectedBase = join(outside, "protected");
		mkdirSync(join(protectedBase, "init.d"), { recursive: true });
		const sentinel = join(protectedBase, "init.d", "zz-ottr-mirror.gradle");
		writeFileSync(sentinel, `// ${MANAGED_MARKER}\n`);
		symlinkSync(protectedBase, join(home, ".gradle"));
		const npmPort = await releasedPort();
		const mavenPort = await releasedPort();

		const { wired } = await wiring({
			home,
			hostsPath: join(freshDir("gradle-del-hosts"), "etc-hosts"),
			dataDir: freshDir("gradle-del-data"),
			npmPort,
			mavenPort,
		});

		expect(wired).toEqual([]);
		expect(existsSync(sentinel)).toBe(true);
		expect(readFileSync(sentinel, "utf8")).toBe(`// ${MANAGED_MARKER}\n`);
	});

	test("down: a planted .m2 symlink cannot redirect the settings.xml delete", async () => {
		// Blocker 16: same parent-chain rule for the Maven settings.
		const home = freshDir("maven-del-symlink-home");
		const outside = freshDir("maven-del-symlink-outside");
		const protectedDir = join(outside, "protected");
		mkdirSync(protectedDir, { recursive: true });
		const sentinel = join(protectedDir, "settings.xml");
		writeFileSync(sentinel, `<!-- ${MANAGED_MARKER} -->\n`);
		symlinkSync(protectedDir, join(home, ".m2"));
		const npmPort = await releasedPort();
		const mavenPort = await releasedPort();

		const { wired } = await wiring({
			home,
			hostsPath: join(freshDir("maven-del-hosts"), "etc-hosts"),
			dataDir: freshDir("maven-del-data"),
			npmPort,
			mavenPort,
		});

		expect(wired).toEqual([]);
		expect(existsSync(sentinel)).toBe(true);
		expect(readFileSync(sentinel, "utf8")).toBe(`<!-- ${MANAGED_MARKER} -->\n`);
	});
});

describe("host pin byte handling", () => {
	test("up then down restores the foreign prefix byte for byte", async () => {
		const home = freshDir("pin-cycle-home");
		const hostsPath = join(home, "etc-hosts");
		const dataDir = freshDir("pin-cycle-data");
		writeCa(dataDir);
		writeFileSync(hostsPath, FOREIGN_HOSTS);
		const bundle = writeBundle(freshDir("pin-cycle-bundle"));
		const npmPort = await listenOnEphemeralPort();
		const mavenPort = await listenOnEphemeralPort();

		await wiring({
			home,
			hostsPath,
			dataDir,
			systemCaPath: bundle,
			npmPort,
			mavenPort,
		});
		const pinned = readFileSync(hostsPath, "utf8");
		expect(pinned.startsWith(FOREIGN_HOSTS)).toBe(true);
		expect(pinned).toContain(HOSTS_END);

		const downNpm = await releasedPort();
		const downMaven = await releasedPort();
		const { wired } = await wiring({
			home,
			hostsPath,
			dataDir,
			systemCaPath: bundle,
			npmPort: downNpm,
			mavenPort: downMaven,
		});

		expect(wired).toEqual([]);
		expect(readFileSync(hostsPath, "utf8")).toBe(FOREIGN_HOSTS);
		expect(readFileSync(bundle, "utf8")).toBe("EXISTING SYSTEM ROOT\n");
	});
});

describe("planted FIFO hardening", () => {
	fifoTest(
		"a FIFO at the gradle init script cannot block the wiring",
		async () => {
			const home = freshDir("fifo-gradle-home");
			mkdirSync(join(home, ".gradle", "init.d"), { recursive: true });
			mkfifo(join(home, GRADLE_SCRIPT));
			const npmPort = await releasedPort();
			const mavenPort = await listenOnEphemeralPort();

			const started = Date.now();
			const { wired } = await wiring({
				home,
				hostsPath: join(freshDir("fifo-gradle-hosts"), "etc-hosts"),
				dataDir: freshDir("fifo-gradle-data"),
				npmPort,
				mavenPort,
			});

			// The read refuses the FIFO instead of blocking on it forever, so
			// the managed filename counts as foreign and the wiring moves on.
			expect(Date.now() - started).toBeLessThan(1000);
			expect(wired).toEqual(["maven"]);
			expect(lstatSync(join(home, GRADLE_SCRIPT)).isFIFO()).toBe(true);
		},
	);

	fifoTest(
		"a FIFO at the turn CA path fails the wiring instead of blocking",
		async () => {
			const home = freshDir("fifo-ca-home");
			const dataDir = freshDir("fifo-ca-data");
			writeCa(dataDir);
			mkdirSync(join(home, ".ottr-mirror"), { recursive: true });
			mkfifo(join(home, ".ottr-mirror", "ca.pem"));
			const npmPort = await listenOnEphemeralPort();
			const mavenPort = await listenOnEphemeralPort();

			const started = Date.now();
			let threw: unknown = null;
			try {
				await wiring({
					home,
					hostsPath: join(freshDir("fifo-ca-hosts"), "etc-hosts"),
					dataDir,
					systemCaPath: writeBundle(freshDir("fifo-ca-bundle")),
					npmPort,
					mavenPort,
				});
			} catch (err) {
				threw = err;
			}

			expect(Date.now() - started).toBeLessThan(1000);
			expect(threw).not.toBeNull();
		},
	);

	fifoTest(
		"a FIFO at the maven settings name cannot block the wiring",
		async () => {
			const home = freshDir("fifo-maven-home");
			mkdirSync(join(home, ".m2"), { recursive: true });
			mkfifo(join(home, ".m2", "settings.xml"));
			const npmPort = await releasedPort();
			const mavenPort = await listenOnEphemeralPort();

			const started = Date.now();
			const { wired } = await wiring({
				home,
				hostsPath: join(freshDir("fifo-maven-hosts"), "etc-hosts"),
				dataDir: freshDir("fifo-maven-data"),
				npmPort,
				mavenPort,
			});

			// The name is occupied, so the wiring never touches it; gradle
			// (probed up alongside) wires normally.
			expect(Date.now() - started).toBeLessThan(1000);
			expect(wired).toEqual(["gradle"]);
		},
	);
});

describe("planted unix sockets", () => {
	test("a socket at the gradle script or settings.xml is skipped, mirror on and off", async () => {
		const home = freshDir("socket-home");
		mkdirSync(join(home, ".gradle", "init.d"), { recursive: true });
		mkdirSync(join(home, ".m2"), { recursive: true });
		const gradleSocket = join(home, GRADLE_SCRIPT);
		const mavenSocket = join(home, ".m2", "settings.xml");
		await plantSocket(gradleSocket);
		await plantSocket(mavenSocket);
		// Both probes refuse: the wiring runs its delete paths, and they
		// meet the sockets and must leave them alone, not open them
		// (open answers ENXIO).
		const downPort = await releasedPort();
		const down = await wiring({
			home,
			hostsPath: join(freshDir("socket-down-hosts"), "etc-hosts"),
			dataDir: freshDir("socket-down-data"),
			npmPort: downPort,
			mavenPort: downPort,
		});
		expect(down.wired).toEqual([]);

		// Mirror on: the sockets are foreign entries; the wiring skips
		// both names and never throws on the ENXIO opens.
		const up = await wiring({
			home,
			hostsPath: join(freshDir("socket-up-hosts"), "etc-hosts"),
			dataDir: freshDir("socket-up-data"),
			npmPort: await listenOnEphemeralPort(),
			mavenPort: await listenOnEphemeralPort(),
		});
		expect(up.wired).toEqual([]);

		expect(lstatSync(gradleSocket).isSocket()).toBe(true);
		expect(lstatSync(mavenSocket).isSocket()).toBe(true);
	}, 20_000);
});

describe("planted unreadable entries", () => {
	test("a 000-mode dir and an unreadable managed file are skipped, mirror off and on", async () => {
		const home = freshDir("hostile-home");
		mkdirSync(join(home, ".gradle", "init.d"), { recursive: true });
		mkdirSync(join(home, ".m2"), { recursive: true });
		// The shapes the look-before-you-open rule exists for: a
		// directory of mode 000 at the script name, and a regular
		// managed file this uid cannot read.
		const hostileDir = join(home, GRADLE_SCRIPT);
		mkdirSync(hostileDir);
		chmodSync(hostileDir, 0o000);
		const foreignSettings = join(home, ".m2", "settings.xml");
		// Foreign bytes without the managed marker: the cleanup must
		// leave this file for every user — a root daemon can read mode
		// 000 and still must not delete it, and the Maven setup must
		// skip the occupied name for the same reason.
		writeFileSync(foreignSettings, "<operator settings>\n");
		chmodSync(foreignSettings, 0o000);
		const downPort = await releasedPort();

		// Mirror off: the delete paths lstat first, see no regular
		// readable file, and never open the hostile names.
		const down = await wiring({
			home,
			hostsPath: join(freshDir("hostile-down-hosts"), "etc-hosts"),
			dataDir: freshDir("hostile-down-data"),
			npmPort: downPort,
			mavenPort: downPort,
		});
		expect(down.wired).toEqual([]);

		// Mirror on: the occupied names are foreign entries; the wiring
		// checks them without opening them away.
		const up = await wiring({
			home,
			hostsPath: join(freshDir("hostile-up-hosts"), "etc-hosts"),
			dataDir: freshDir("hostile-up-data"),
			npmPort: await listenOnEphemeralPort(),
			mavenPort: await listenOnEphemeralPort(),
		});
		expect(up.wired).toEqual([]);

		// Both entries held mode 000 through both runs; readable only
		// now, for the readback.
		chmodSync(hostileDir, 0o755);
		chmodSync(foreignSettings, 0o644);
		expect(lstatSync(hostileDir).isDirectory()).toBe(true);
		const settings = readFileSync(foreignSettings, "utf8");
		expect(settings).toContain("<operator settings>");
		expect(settings).not.toContain(MANAGED_MARKER);
	}, 20_000);
});

describe("board ca read", () => {
	test("a data dir behind a symlink still wires npm", async () => {
		const home = freshDir("ca-symlink-home");
		const realData = freshDir("ca-symlink-data-real");
		writeCa(realData);
		const dataLink = join(freshDir("ca-symlink-data"), "linked");
		symlinkSync(realData, dataLink);
		const npmPort = await listenOnEphemeralPort();
		const mavenPort = await listenOnEphemeralPort();

		const { wired, env } = await wiring({
			home,
			hostsPath: join(freshDir("ca-symlink-hosts"), "etc-hosts"),
			dataDir: dataLink,
			systemCaPath: writeBundle(freshDir("ca-symlink-bundle")),
			npmPort,
			mavenPort,
		});

		// The CA file is board-owned: the by-name read follows the data
		// dir's symlink like main, and the npm pin lands.
		expect(wired).toContain("npm");
		expect(env.NODE_EXTRA_CA_CERTS).toContain(".ottr-mirror");
	});
});

describe("ownership handover", () => {
	afterAll(() => {
		mock.module("node:fs", () => ({ ...realFs }));
	});

	test("a symlink swapped in at the ownership call never chowns the outside target", async () => {
		const home = freshDir("chown-window-home");
		const outside = freshDir("chown-window-outside");
		const victim = join(outside, "victim.conf");
		writeFileSync(victim, "victim\n");
		const before = lstatSync(victim);
		const scriptPath = join(home, GRADLE_SCRIPT);
		let swaps = 0;
		const swapIn = (path: string): void => {
			if (path !== scriptPath) return;
			const st = lstatSync(path, { throwIfNoEntry: false });
			if (st === undefined || st.isSymbolicLink() || !st.isFile()) return;
			unlinkSync(path);
			symlinkSync(victim, path);
			swaps++;
		};
		const savedChown = realFs.chownSync;
		const savedFchown = realFs.fchownSync;
		mock.module("node:fs", () => ({
			...realFs,
			chownSync(path: string, uid: number, gid: number) {
				// The vulnerable ordering (OTTR-1607): the swap lands first,
				// then a chown by path follows the link outside the home.
				swapIn(path);
				savedChown(path, uid, gid);
			},
			fchownSync(fd: number, uid: number, gid: number) {
				savedFchown(fd, uid, gid);
				// The fixed ordering: the ownership already landed on the held
				// inode, so the same swap touches nothing outside the home.
				swapIn(scriptPath);
			},
		}));
		let result: { wired: string[] } | null = null;
		try {
			const raced = (await import(
				// The query re-evaluates mirror.ts, so its node:fs bindings pick
				// up the mock above (mock.module cannot reach a live import).
				// @ts-expect-error: the query suffix is bun-only cache busting.
				"./mirror.ts?chown-window"
			)) as typeof mirrorModule;
			const npmPort = await releasedPort();
			const mavenPort = await listenOnEphemeralPort();
			result = await raced.applyMirrorWiring({
				home,
				env: {},
				hostsPath: false,
				dataDir: freshDir("chown-window-data"),
				probe: localProbe(npmPort, mavenPort),
				probeTimeoutMs: 500,
			});
		} finally {
			mock.module("node:fs", () => ({ ...realFs }));
		}
		expect(swaps).toBe(1);
		expect(result?.wired).toContain("gradle");
		const after = lstatSync(victim);
		expect(after.uid).toBe(before.uid);
		expect(after.gid).toBe(before.gid);
		expect(after.ctimeMs).toBe(before.ctimeMs);
	});
});
/**
 * The parent-dir swap race's second actor: a real separate process (the
 * reviewer repro's shape, no mocks) that keeps both managed names swapped to
 * a symlink pointing outside the home, with dwell periods so the wiring's
 * check-then-use windows are hit often. It renames a real dir aside, plants
 * the symlink, holds it, leaves the name absent, and repeats. Every
 * successful swap is counted into a file the test reads afterwards, so the
 * race coverage is observed, not assumed. The dwells are the integration
 * exception to the no-timers test rule: another process's syscall timing
 * cannot be driven by fake timers, and the test body itself awaits real
 * events only (the wiring promise, the child's exit). The child ends by
 * itself after 60 s (a wall-clock check inside its synchronous loop).
 */
const SWAPPER_SOURCE = `
const { lstatSync, unlinkSync, renameSync, symlinkSync, rmSync, appendFileSync } = require("node:fs");
const [home, outsideGradle, outsideM2, counterPath] = process.argv.slice(2);
const targets = [
	[home + "/.gradle", outsideGradle, true],
	[home + "/.m2", outsideM2, false],
];
const busy = (ms) => { const end = performance.now() + ms; while (performance.now() < end); };
// Self-deadline checked in the loop: the synchronous loop starves every
// timer, so the child must read the clock itself. It ends by itself after
// 60 s no matter what happens to the parent.
const deadline = Date.now() + 60000;
// One appended byte per successful .gradle swap that replaced a real
// folder: an append of one byte is never half done, so a SIGKILL between
// swaps cannot truncate the count.
const bump = () => { try { appendFileSync(counterPath, "x"); } catch {} };
while (Date.now() < deadline) {
	for (const [name, outside, counts] of targets) {
		try { rmSync(name + ".swp", { recursive: true, force: true }); } catch {}
		const st = lstatSync(name, { throwIfNoEntry: false });
		let folderAside = false;
		if (st !== undefined && st.isDirectory()) {
			try { renameSync(name, name + ".swp"); folderAside = true; } catch {}
		}
		try { unlinkSync(name); } catch {}
		try { symlinkSync(outside, name); if (counts && folderAside) bump(); } catch {}
	}
	busy(0.4);
	for (const [name] of targets) {
		try { unlinkSync(name); } catch {}
	}
	busy(0.4);
}
`;

/** Reset one race iteration's home to two real dirs. The swapper races this
 * reset itself, so the removals tolerate a lost race and re-check, and the
 * mkdirs tolerate only the swapper's EEXIST (any other error is real). */
function resetSwapRaceHome(home: string): void {
	for (const name of [".gradle", ".gradle.swp", ".m2", ".m2.swp"]) {
		const path = join(home, name);
		for (let attempt = 0; attempt < 10; attempt++) {
			try {
				rmSync(path, { recursive: true, force: true });
			} catch {
				// The swapper moved or removed the tree mid-rm; try again.
				continue;
			}
			if (lstatSync(path, { throwIfNoEntry: false }) === undefined) break;
		}
	}
	for (const name of [".gradle", ".m2"]) {
		try {
			mkdirSync(join(home, name));
		} catch (err) {
			// The swapper planted its symlink first (EEXIST): the wiring
			// anchors or refuses either way.
			if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
		}
	}
}

describe("parent-dir swap race", () => {
	test("a concurrent .gradle/.m2 swap during the wiring never escapes the home", async () => {
		const home = freshDir("swap-race-home");
		const outsideGradle = freshDir("swap-race-outside-gradle");
		const outsideM2 = freshDir("swap-race-outside-m2");
		// The Gradle target carries an init.d folder, so a swapped `.gradle`
		// reaches the wiring's script write; the dirs hold modes a home dir
		// does not use. Any escaped write or chown changes the recorded
		// names, owner or mode below.
		mkdirSync(join(outsideGradle, "init.d"));
		chmodSync(outsideGradle, 0o755);
		chmodSync(outsideM2, 0o700);
		const gradleBefore = lstatSync(outsideGradle);
		const m2Before = lstatSync(outsideM2);
		const gradleNamesBefore = readdirSync(outsideGradle).sort();
		const gradleInitPath = join(outsideGradle, "init.d");
		const gradleInitStatBefore = lstatSync(gradleInitPath);
		const gradleInitNamesBefore = readdirSync(gradleInitPath).sort();
		const m2NamesBefore = readdirSync(outsideM2).sort();
		const counterPath = join(freshDir("swap-race-counter"), "swaps");
		const runnerPath = join(freshDir("swap-race-runner"), "swapper.cjs");
		writeFileSync(runnerPath, SWAPPER_SOURCE);
		const child = spawn(
			process.execPath,
			[runnerPath, home, outsideGradle, outsideM2, counterPath],
			{ stdio: ["ignore", "ignore", "pipe"] },
		);
		let runnerCrash = "";
		child.stderr?.on("data", (chunk: Buffer) => {
			runnerCrash += chunk.toString();
		});
		const exited = Promise.withResolvers<string | null>();
		child.once("exit", (_code, signal) => exited.resolve(signal ?? null));
		let swapperSignal: string | null = null;
		let wiredRuns = 0;
		// Every wiring error is collected and asserted below: a lost race
		// mid-loop must surface, never vanish.
		const raceErrors: string[] = [];
		const swaps = () =>
			existsSync(counterPath) ? readFileSync(counterPath, "utf8").length : 0;
		// A fast host ends 1000 runs before the swapper has raced enough of them.
		const giveUp = Date.now() + 15_000;
		try {
			for (let i = 0; i < 1000 || (swaps() < 100 && Date.now() < giveUp); i++) {
				resetSwapRaceHome(home);
				try {
					const { wired } = await applyMirrorWiring({
						home,
						env: {},
						hostsPath: false,
						probe: async () => "127.0.0.1",
						probeTimeoutMs: 100,
					});
					if (wired.length > 0) wiredRuns += 1;
				} catch (err) {
					raceErrors.push(String(err));
				}
			}
		} finally {
			child.kill("SIGKILL");
			swapperSignal = await exited.promise;
		}
		// The swapper must have run until we killed it, and it must have
		// landed real swaps during the calls: a child that never swapped
		// would make every check below pass vacuously.
		expect(swapperSignal).toBe("SIGKILL");
		expect(runnerCrash).toBe("");
		expect(raceErrors).toEqual([]);
		expect(swaps()).toBeGreaterThanOrEqual(100);
		// The race must not turn the wiring into a permanent refusal.
		expect(wiredRuns).toBeGreaterThan(0);
		// The outside dirs hold exactly what they held before: no names,
		// owner, or mode may change, and the swapped-in init.d stays empty
		// and keeps its owner.
		const gradleAfter = lstatSync(outsideGradle);
		expect(gradleAfter.uid).toBe(gradleBefore.uid);
		expect(gradleAfter.gid).toBe(gradleBefore.gid);
		expect(gradleAfter.mode & 0o7777).toBe(gradleBefore.mode & 0o7777);
		expect(readdirSync(outsideGradle).sort()).toEqual(gradleNamesBefore);
		const gradleInitAfter = lstatSync(gradleInitPath);
		expect(gradleInitAfter.uid).toBe(gradleInitStatBefore.uid);
		expect(gradleInitAfter.gid).toBe(gradleInitStatBefore.gid);
		expect(gradleInitAfter.mode & 0o7777).toBe(
			gradleInitStatBefore.mode & 0o7777,
		);
		expect(readdirSync(gradleInitPath).sort()).toEqual(gradleInitNamesBefore);
		const m2After = lstatSync(outsideM2);
		expect(m2After.uid).toBe(m2Before.uid);
		expect(m2After.gid).toBe(m2Before.gid);
		expect(m2After.mode & 0o7777).toBe(m2Before.mode & 0o7777);
		expect(readdirSync(outsideM2).sort()).toEqual(m2NamesBefore);
	}, 20_000);
});

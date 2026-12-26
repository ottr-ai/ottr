import { afterAll, describe, expect, mock, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as nodeFs from "node:fs";
import {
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
afterAll(() => {
	for (const server of servers) server.close();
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

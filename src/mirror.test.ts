import { afterAll, describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { type AddressInfo, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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

function writeCa(dataDir: string): string {
	const caPath = mirrorCaPath(dataDir);
	mkdirSync(dirname(caPath), { recursive: true });
	writeFileSync(caPath, "fixture ca bytes\n");
	return caPath;
}

async function wiring(opts: {
	home: string;
	hostsPath: string;
	dataDir: string;
	npmPort: number;
	mavenPort: number;
	env?: Record<string, string | undefined>;
}): Promise<{ wired: string[]; env: Record<string, string | undefined> }> {
	const env: Record<string, string | undefined> = opts.env ?? {};
	const result = await applyMirrorWiring({
		home: opts.home,
		env,
		hostsPath: opts.hostsPath,
		dataDir: opts.dataDir,
		probe: localProbe(opts.npmPort, opts.mavenPort),
		probeTimeoutMs: 500,
	});
	return { wired: result.wired, env };
}

const FOREIGN_HOSTS = "127.0.0.1 localhost\n::1 localhost ip6-localhost\n";
const STALE_PIN = `${HOSTS_BEGIN}\n10.53.0.9 ${MIRROR_NPM_HOSTNAME}\n${HOSTS_END}\n`;
const FRESH_PIN = `127.0.0.1 ${MIRROR_NPM_HOSTNAME}`;
const GRADLE_SCRIPT = join(".gradle", "init.d", "zz-ottr-mirror.gradle");
const MANAGED_MARKER = "ottr-mirror managed file";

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
});

describe("npm hosts pin", () => {
	test("appends the pin block and sets NODE_EXTRA_CA_CERTS when mirror and CA are up", async () => {
		const home = freshDir("npm-up");
		const hostsPath = join(home, "etc-hosts");
		const dataDir = freshDir("npm-up-data");
		writeFileSync(hostsPath, FOREIGN_HOSTS);
		const caPath = writeCa(dataDir);
		const npmPort = await listenOnEphemeralPort();
		const mavenPort = await releasedPort();

		const { wired, env } = await wiring({
			home,
			hostsPath,
			dataDir,
			npmPort,
			mavenPort,
		});

		expect(wired).toEqual(["npm"]);
		expect(env.NODE_EXTRA_CA_CERTS).toBe(caPath);
		expect(readFileSync(hostsPath, "utf8")).toBe(
			`${FOREIGN_HOSTS}${HOSTS_BEGIN}\n${FRESH_PIN}\n${HOSTS_END}\n`,
		);
	});

	test("leaves a foreign hosts file and env untouched when the mirror is down", async () => {
		const home = freshDir("npm-down");
		const hostsPath = join(home, "etc-hosts");
		const dataDir = freshDir("npm-down-data");
		writeFileSync(hostsPath, FOREIGN_HOSTS);
		const npmPort = await releasedPort();
		const mavenPort = await releasedPort();

		const { wired, env } = await wiring({
			home,
			hostsPath,
			dataDir,
			npmPort,
			mavenPort,
			env: { NODE_EXTRA_CA_CERTS: "/foreign/ca.pem" },
		});

		expect(wired).toEqual([]);
		expect(readFileSync(hostsPath, "utf8")).toBe(FOREIGN_HOSTS);
		expect(env.NODE_EXTRA_CA_CERTS).toBe("/foreign/ca.pem");
	});

	test("removes a stale pin block when the mirror is down", async () => {
		const home = freshDir("npm-stale");
		const hostsPath = join(home, "etc-hosts");
		const dataDir = freshDir("npm-stale-data");
		writeFileSync(hostsPath, `${FOREIGN_HOSTS}${STALE_PIN}`);
		const npmPort = await releasedPort();
		const mavenPort = await releasedPort();

		const { wired } = await wiring({
			home,
			hostsPath,
			dataDir,
			npmPort,
			mavenPort,
		});

		expect(wired).toEqual([]);
		expect(readFileSync(hostsPath, "utf8")).toBe(FOREIGN_HOSTS);
	});

	test("pins only when the CA exists", async () => {
		const home = freshDir("npm-ca");
		const hostsPath = join(home, "etc-hosts");
		const dataDir = freshDir("npm-ca-data");
		writeFileSync(hostsPath, FOREIGN_HOSTS);
		const npmPort = await listenOnEphemeralPort();
		const mavenPort = await releasedPort();

		const missing = await wiring({
			home,
			hostsPath,
			dataDir,
			npmPort,
			mavenPort,
		});
		expect(missing.wired).toEqual([]);
		expect(missing.env.NODE_EXTRA_CA_CERTS).toBeUndefined();
		expect(readFileSync(hostsPath, "utf8")).toBe(FOREIGN_HOSTS);

		const caPath = writeCa(dataDir);
		const present = await wiring({
			home,
			hostsPath,
			dataDir,
			npmPort,
			mavenPort,
		});
		expect(present.wired).toEqual(["npm"]);
		expect(present.env.NODE_EXTRA_CA_CERTS).toBe(caPath);
		expect(readFileSync(hostsPath, "utf8")).toBe(
			`${FOREIGN_HOSTS}${HOSTS_BEGIN}\n${FRESH_PIN}\n${HOSTS_END}\n`,
		);
	});

	test("is idempotent while up and cleans the block once the mirror goes down", async () => {
		const home = freshDir("npm-idem");
		const hostsPath = join(home, "etc-hosts");
		const dataDir = freshDir("npm-idem-data");
		writeFileSync(hostsPath, FOREIGN_HOSTS);
		writeCa(dataDir);
		const npmPort = await listenOnEphemeralPort();
		const mavenPort = await releasedPort();

		await wiring({ home, hostsPath, dataDir, npmPort, mavenPort });
		const second = await wiring({
			home,
			hostsPath,
			dataDir,
			npmPort,
			mavenPort,
		});
		expect(second.wired).toEqual(["npm"]);
		expect(readFileSync(hostsPath, "utf8")).toBe(
			`${FOREIGN_HOSTS}${HOSTS_BEGIN}\n${FRESH_PIN}\n${HOSTS_END}\n`,
		);

		const downPort = await releasedPort();
		const down = await wiring({
			home,
			hostsPath,
			dataDir,
			npmPort: downPort,
			mavenPort,
		});
		expect(down.wired).toEqual([]);
		expect(down.env.NODE_EXTRA_CA_CERTS).toBeUndefined();
		expect(readFileSync(hostsPath, "utf8")).toBe(FOREIGN_HOSTS);
	});
});

describe("gradle init script", () => {
	test("writes the init script when reposilite answers", async () => {
		const home = freshDir("gradle-up");
		const hostsPath = join(home, "etc-hosts");
		const dataDir = freshDir("gradle-up-data");
		const npmPort = await releasedPort();
		const mavenPort = await listenOnEphemeralPort();

		const { wired } = await wiring({
			home,
			hostsPath,
			dataDir,
			npmPort,
			mavenPort,
		});

		expect(wired).toEqual(["gradle", "maven"]);
		const script = readFileSync(join(home, GRADLE_SCRIPT), "utf8");
		expect(script).toContain(MANAGED_MARKER);
		expect(script).toContain(`maven { url '${MAVEN_MIRROR_URL}' }`);
	});

	test("skips entirely when a foreign init script exists", async () => {
		const home = freshDir("gradle-foreign");
		const hostsPath = join(home, "etc-hosts");
		const dataDir = freshDir("gradle-foreign-data");
		const foreign = join(home, ".gradle", "init.d", "user.gradle");
		mkdirSync(dirname(foreign), { recursive: true });
		writeFileSync(foreign, "// user's own init script\n");
		const npmPort = await releasedPort();
		const mavenPort = await listenOnEphemeralPort();

		const { wired } = await wiring({
			home,
			hostsPath,
			dataDir,
			npmPort,
			mavenPort,
		});

		expect(wired).toEqual(["maven"]);
		expect(existsSync(join(home, GRADLE_SCRIPT))).toBe(false);
		expect(readFileSync(foreign, "utf8")).toBe("// user's own init script\n");
	});

	test("deletes our init script when the mirror goes down and keeps foreign scripts", async () => {
		const home = freshDir("gradle-down");
		const hostsPath = join(home, "etc-hosts");
		const dataDir = freshDir("gradle-down-data");
		const npmPort = await releasedPort();
		const mavenPort = await listenOnEphemeralPort();

		await wiring({ home, hostsPath, dataDir, npmPort, mavenPort });
		const foreign = join(home, ".gradle", "init.d", "user.gradle");
		writeFileSync(foreign, "// user's own init script\n");

		const downPort = await releasedPort();
		const { wired } = await wiring({
			home,
			hostsPath,
			dataDir,
			npmPort,
			mavenPort: downPort,
		});

		expect(wired).toEqual([]);
		expect(existsSync(join(home, GRADLE_SCRIPT))).toBe(false);
		expect(readFileSync(foreign, "utf8")).toBe("// user's own init script\n");
	});
});

describe("maven settings.xml", () => {
	test("writes settings.xml when none exists", async () => {
		const home = freshDir("maven-up");
		const hostsPath = join(home, "etc-hosts");
		const dataDir = freshDir("maven-up-data");
		const npmPort = await releasedPort();
		const mavenPort = await listenOnEphemeralPort();

		const { wired } = await wiring({
			home,
			hostsPath,
			dataDir,
			npmPort,
			mavenPort,
		});

		expect(wired).toEqual(["gradle", "maven"]);
		const settings = readFileSync(join(home, ".m2", "settings.xml"), "utf8");
		expect(settings).toContain(MANAGED_MARKER);
		expect(settings).toContain(`<url>${MAVEN_MIRROR_URL}</url>`);
		expect(settings).toContain("<mirrorOf>central</mirrorOf>");
	});

	test("keeps a foreign settings.xml", async () => {
		const home = freshDir("maven-foreign");
		const hostsPath = join(home, "etc-hosts");
		const dataDir = freshDir("maven-foreign-data");
		const settingsPath = join(home, ".m2", "settings.xml");
		mkdirSync(dirname(settingsPath), { recursive: true });
		writeFileSync(settingsPath, "<settings><!-- provisioned --></settings>\n");
		const npmPort = await releasedPort();
		const mavenPort = await listenOnEphemeralPort();

		const { wired } = await wiring({
			home,
			hostsPath,
			dataDir,
			npmPort,
			mavenPort,
		});

		expect(wired).toEqual(["gradle"]);
		expect(readFileSync(settingsPath, "utf8")).toBe(
			"<settings><!-- provisioned --></settings>\n",
		);
	});

	test("deletes our settings.xml when the mirror goes down and keeps a foreign one", async () => {
		const home = freshDir("maven-down");
		const hostsPath = join(home, "etc-hosts");
		const dataDir = freshDir("maven-down-data");
		const settingsPath = join(home, ".m2", "settings.xml");
		const npmPort = await releasedPort();
		const mavenPort = await listenOnEphemeralPort();

		await wiring({ home, hostsPath, dataDir, npmPort, mavenPort });
		expect(existsSync(settingsPath)).toBe(true);

		const downPort = await releasedPort();
		await wiring({ home, hostsPath, dataDir, npmPort, mavenPort: downPort });
		expect(existsSync(settingsPath)).toBe(false);

		writeFileSync(settingsPath, "<settings><!-- provisioned --></settings>\n");
		const again = await wiring({
			home,
			hostsPath,
			dataDir,
			npmPort,
			mavenPort: downPort,
		});
		expect(again.wired).toEqual([]);
		expect(readFileSync(settingsPath, "utf8")).toBe(
			"<settings><!-- provisioned --></settings>\n",
		);
	});
});

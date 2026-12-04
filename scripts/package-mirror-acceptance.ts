// Host acceptance for the optional package mirror (OTTR-1406).
// Spec: docs/specs/package-mirror.md, section "Acceptance checks".
// Runs on the HOST that operates the compose stack (docker CLI + compose v2);
// a work container has no docker engine. Node/bun stdlib only.
// Usage: bun scripts/package-mirror-acceptance.ts
//
// S0  profile off: `docker compose config` is byte-identical to origin/main.
// S1  mirror serves an install while the npm upstream is dead; lockfiles stay
//     clean (bun.lock + package-lock.json). Must fail before this card.
// S1g gradle fixture: warm the mirror, kill reposilite's upstream, re-resolve
//     from cache in a fresh GRADLE_USER_HOME.
// S2  mirror stopped: pins and managed files removed, installs pass through
//     the public registries; mirrors restarted afterwards.
// S3  measured memory of verdaccio, reposilite, mirror-janitor.
// S4  optional clipshelf gate timing; needs CLIPSHELF_DIR + CLIPSHELF_GRADLE_CMD.
//
// Dead-upstream override: the one-shot recreations set the service's `dns` to
// 127.0.0.1, so upstream fetches fail instantly while the cache volume and the
// tracked config stay untouched. A negative control (an uncached artifact must
// stop answering) proves the override applied; the scenario fails honestly if
// upstream still answers.
//
// The script never starts the mirror implicitly: every compose call carries
// COMPOSE_PROFILES=mirror or --profile mirror, and S0 unsets the variable. It
// never runs `compose down`, never removes volumes, never kills processes it
// did not start.

import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

const HOSTS_BEGIN =
	"# ottr-mirror begin (managed by ottr; docs/specs/package-mirror.md)";
const HOSTS_END = "# ottr-mirror end";
// sed address form: the marker itself contains "/" (docs/specs/...), which must
// be escaped inside the /pattern/ delimiters.
const HOSTS_BEGIN_SED = HOSTS_BEGIN.replace(/\//g, "\\/");
const HOSTS_END_SED = HOSTS_END.replace(/\//g, "\\/");
const GRADLE_VERSION = "8.14.2";
// Kept across runs so the Gradle distribution downloads once.
const WORKER_CACHE = "/tmp/ottr-mirror-accept-cache";
const RUN_DIR_PREFIX = "/tmp/ottr-mirror-accept-run-";

const UP_TIMEOUT_MS = 120_000;
const BUILD_TIMEOUT_MS = 900_000;
const READY_TIMEOUT_MS = 60_000;
const INSTALL_TIMEOUT_MS = 300_000;
const GRADLE_TIMEOUT_MS = 600_000;
const APT_TIMEOUT_MS = 900_000;

const pexec = promisify(execFile);
const tail = (s: string, n = 300) => {
	const t = (s ?? "").trim().replace(/\s+/g, " ");
	return t.length > n ? `…${t.slice(-n)}` : t;
};

type Run = { code: number; stdout: string; stderr: string };
type Ctx = { hostTmp: string; workerRun: string };
type Log = (line: string) => void;

async function run(
	file: string,
	args: string[],
	opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeout?: number } = {},
): Promise<Run> {
	try {
		const r = await pexec(file, args, {
			cwd: opts.cwd,
			env: opts.env,
			timeout: opts.timeout ?? 120_000,
			maxBuffer: 64 * 1024 * 1024,
			encoding: "utf8",
		});
		return { code: 0, stdout: r.stdout, stderr: r.stderr };
	} catch (err) {
		const e = err as {
			code?: number | null;
			killed?: boolean;
			stdout?: string;
			stderr?: string;
			message?: string;
		};
		return {
			code: e.code ?? (e.killed ? 124 : 1),
			stdout: e.stdout ?? "",
			stderr: e.stderr ?? e.message ?? String(err),
		};
	}
}

// profile undefined deletes COMPOSE_PROFILES so a value in the operator's shell
// can never turn the mirror on behind this script's back.
async function compose(
	args: string[],
	profile?: "mirror",
	timeout = UP_TIMEOUT_MS,
): Promise<Run> {
	const env = { ...process.env };
	if (profile) env.COMPOSE_PROFILES = profile;
	else delete env.COMPOSE_PROFILES;
	return run("docker", ["compose", ...args], { cwd: repoRoot, env, timeout });
}

async function workerSh(script: string, timeout = 120_000): Promise<Run> {
	return compose(
		["exec", "-T", "worker-a", "sh", "-c", script],
		"mirror",
		timeout,
	);
}

// Compose resolves the project by the file in repoRoot, so these calls always
// address the operator's stack whatever -p or COMPOSE_PROJECT_NAME they use.
async function serviceIp(service: string, log: Log): Promise<string> {
	const ps = await compose(["ps", "-q", service], "mirror");
	if (ps.code !== 0 || ps.stdout.trim() === "")
		throw new Error(
			`compose ps -q ${service} found no container: ${tail(ps.stderr) || "empty list"}`,
		);
	const id = ps.stdout.trim().split("\n")[0]?.trim();
	if (!id)
		throw new Error(
			`compose ps -q ${service} returned no id: ${tail(ps.stderr) || "empty list"}`,
		);
	const ins = await run("docker", [
		"inspect",
		"-f",
		"{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}",
		id,
	]);
	if (ins.code !== 0)
		throw new Error(`docker inspect ${id} failed: ${tail(ins.stderr)}`);
	const ip = ins.stdout.trim().split(/\s+/)[0];
	if (!ip) throw new Error(`docker inspect ${id} returned no IP address`);
	log(`${service} container IP: ${ip}`);
	return ip;
}

// /etc/hosts is bind-mounted: `sed -i` fails with "device busy", so rewrite
// through cat > (truncate in place is allowed).
async function applyHostsPin(log: Log): Promise<string> {
	const ip = await serviceIp("verdaccio", log);
	const script = [
		"set -e",
		`sed '/${HOSTS_BEGIN_SED}/,/${HOSTS_END_SED}/d' /etc/hosts > /tmp/hosts.ottr-accept`,
		`printf '\\n${HOSTS_BEGIN}\\n${ip} registry.npmjs.org\\n${HOSTS_END}\\n' >> /tmp/hosts.ottr-accept`,
		"cat /tmp/hosts.ottr-accept > /etc/hosts",
		"rm -f /tmp/hosts.ottr-accept",
		"grep -n registry.npmjs.org /etc/hosts",
	].join(" && ");
	const r = await workerSh(script, 15_000);
	if (r.code !== 0)
		throw new Error(
			`writing the hosts pin inside worker-a failed: ${tail(r.stdout + r.stderr)}`,
		);
	log(`hosts pin: registry.npmjs.org -> ${ip} (managed block)`);
	return ip;
}

async function recreateService(
	service: string,
	overrideFile: string | null,
	log: Log,
): Promise<void> {
	const args = ["-f", "docker-compose.yml"];
	if (overrideFile) args.push("-f", overrideFile);
	args.push("--profile", "mirror", "up", "-d", "--force-recreate", service);
	const r = await compose(args, "mirror", UP_TIMEOUT_MS);
	if (r.code !== 0)
		throw new Error(
			`compose up -d --force-recreate ${service}${overrideFile ? " (override)" : ""} failed: ${tail(r.stderr)}`,
		);
	log(
		`${service} recreated${overrideFile ? " with the dead-upstream override (dns 127.0.0.1)" : " with its tracked config"}`,
	);
}

// Best-effort restore used in finally blocks: never masks the original error.
async function restoreService(service: string, log: Log): Promise<void> {
	try {
		await recreateService(service, null, log);
	} catch (err) {
		log(
			`WARNING: restoring ${service} to its tracked config failed: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
}

async function deadUpstreamOverride(
	hostTmp: string,
	service: string,
): Promise<string> {
	const file = join(hostTmp, `${service}-dead-upstream.yml`);
	await writeFile(
		file,
		`services:\n  ${service}:\n    dns:\n      - 127.0.0.1\n`,
	);
	return file;
}

// ---------- fixtures (run inside worker-a) ----------

// HOME is always a fresh per-fixture dir: no shared bun/npm cache, so a pass
// can only come from registry round trips (the spec's negative-control proof).
function nodeInstallScript(
	dir: string,
	ca: boolean,
	client: "bun" | "npm",
): string {
	const env = ca
		? `NODE_EXTRA_CA_CERTS=/data/_mirror/ca.pem HOME=${dir}/home`
		: `-u NODE_EXTRA_CA_CERTS HOME=${dir}/home`;
	const install =
		client === "bun"
			? "bun add is-odd@3.0.0"
			: "npm install is-odd@3.0.0 --no-audit --no-fund";
	return `set -e; mkdir -p ${dir}/home; cd ${dir}; printf '{"name":"fixture-npm","version":"1.0.0"}\\n' > package.json; env ${env} ${install}`;
}

const bunLockScript = (dir: string) =>
	`set -e; cd ${dir}; test -f bun.lock; v=$(grep -ci verdaccio bun.lock || true); r=$(grep -ci reposilite bun.lock || true); echo "bun.lock: verdaccio-hits=$v reposilite-hits=$r"; [ "$v" = "0" ] && [ "$r" = "0" ]`;

function npmLockScript(dir: string): string {
	return `set -e; cd ${dir}; test -f package-lock.json; total=$(grep -c '"resolved"' package-lock.json || true); public=$(grep -c '"resolved": "https://registry.npmjs.org/' package-lock.json || true); mirror=$(grep -ci -e verdaccio -e reposilite package-lock.json || true); echo "package-lock.json: resolved=$total resolved-public=$public mirror-hits=$mirror"; [ "$total" -gt 0 ] && [ "$total" = "$public" ] && [ "$mirror" = "0" ]`;
}

// uncached: left-pad / commons-io exist upstream but nothing in this run warms
// them, so a 2xx there means the upstream is still live (override no-op).
const NPM_DEAD_PROBE = `set -e; cached=$(curl -sSk -o /dev/null -w '%{http_code}' --max-time 8 https://registry.npmjs.org/is-odd); dead=$(curl -sSk -o /dev/null -w '%{http_code}' --max-time 8 https://registry.npmjs.org/left-pad); echo "mirror cache is-odd=$cached uncached-left-pad=$dead"; case $cached in 2*) ;; *) echo "cached is-odd not served"; exit 3;; esac; case $dead in 2*) echo "uncached left-pad answered: upstream NOT blocked"; exit 4;; esac`;

const MAVEN_DEAD_PROBE = `set -e; cached=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 8 http://reposilite:8080/central/junit/junit/4.13.2/junit-4.13.2.jar); dead=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 8 http://reposilite:8080/central/commons-io/commons-io/2.16.1/commons-io-2.16.1.pom); echo "mirror cache junit=$cached uncached-commons-io=$dead"; case $cached in 2*) ;; *) echo "cached junit jar not served"; exit 3;; esac; case $dead in 2*) echo "uncached commons-io answered: upstream NOT blocked"; exit 4;; esac`;

// The mirror init script content: same semantics the turn-start wiring writes
// (spec "Maven and Gradle: classic mirror wiring"): mirror first for buildscript,
// project and plugin repositories; project repositories stay in place.
const GRADLE_INIT = `
// ottr-mirror begin (managed by ottr; docs/specs/package-mirror.md)
beforeSettings { settings ->
    settings.pluginManagement {
        repositories {
            maven { url 'http://reposilite:8080/central' }
        }
    }
}
allprojects {
    buildscript {
        repositories {
            maven { url 'http://reposilite:8080/central' }
        }
    }
    repositories {
        maven { url 'http://reposilite:8080/central' }
    }
}
// ottr-mirror end
`.trim();

function writeGradleInitScript(home: string): string {
	return [
		"set -e",
		`mkdir -p ${home}/init.d`,
		`cat > ${home}/init.d/zz-ottr-mirror.gradle <<'EOF'`,
		GRADLE_INIT,
		"EOF",
	].join("\n");
}

function gradleFixtureScript(dir: string): string {
	return [
		"set -e",
		`mkdir -p ${dir}`,
		`cd ${dir}`,
		`printf "rootProject.name = 'ottr-mirror-acceptance'\\n" > settings.gradle`,
		"cat > build.gradle <<'EOF'",
		"apply plugin: 'java'",
		"repositories { mavenCentral() }",
		"dependencies { implementation 'junit:junit:4.13.2' }",
		"EOF",
	].join("\n");
}

function gradleResolveScript(
	home: string,
	fixtureDir: string,
	flags: string,
): string {
	return [
		"set -e",
		`cd ${fixtureDir}`,
		`env -u NODE_EXTRA_CA_CERTS GRADLE_USER_HOME=${home} ${WORKER_CACHE}/gradle-${GRADLE_VERSION}/bin/gradle --no-daemon --console=plain ${flags} dependencies --configuration runtimeClasspath`,
	].join("; ");
}

const ENSURE_JDK =
	"set -e; command -v java >/dev/null 2>&1 || { apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends openjdk-21-jdk-headless; }; command -v unzip >/dev/null 2>&1 || { DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends unzip; }; java -version 2>&1 | head -1";

const ENSURE_GRADLE = `set -e; mkdir -p ${WORKER_CACHE}; cd ${WORKER_CACHE}; [ -f gradle-${GRADLE_VERSION}-bin.zip ] || curl -fsSL --max-time 300 -o gradle-${GRADLE_VERSION}-bin.zip https://services.gradle.org/distributions/gradle-${GRADLE_VERSION}-bin.zip; [ -d gradle-${GRADLE_VERSION} ] || unzip -q gradle-${GRADLE_VERSION}-bin.zip; ./gradle-${GRADLE_VERSION}/bin/gradle --version | head -2`;

// S2: run the removal the turn-start wiring does, and print what went away.
const REMOVAL_SCRIPT = [
	'removed=""',
	'if grep -q "# ottr-mirror begin" /etc/hosts 2>/dev/null; then',
	`  sed '/${HOSTS_BEGIN_SED}/,/${HOSTS_END_SED}/d' /etc/hosts > /tmp/hosts.ottr-accept && cat /tmp/hosts.ottr-accept > /etc/hosts && rm -f /tmp/hosts.ottr-accept`,
	'  removed="$removed /etc/hosts managed block"',
	"fi",
	'if [ -f "$HOME/.gradle/init.d/zz-ottr-mirror.gradle" ]; then rm -f "$HOME/.gradle/init.d/zz-ottr-mirror.gradle"; removed="$removed $HOME/.gradle/init.d/zz-ottr-mirror.gradle"; fi',
	'if [ -f "$HOME/.m2/settings.xml" ] && grep -q ottr-mirror "$HOME/.m2/settings.xml"; then rm -f "$HOME/.m2/settings.xml"; removed="$removed $HOME/.m2/settings.xml"; fi',
	'if [ -n "$removed" ]; then echo "removed:$removed"; else echo "removed: nothing (no managed wiring present)"; fi',
].join("\n");

// ---------- scenarios ----------

async function s0(ctx: Ctx, log: Log): Promise<void> {
	const shown = await run("git", ["show", "origin/main:docker-compose.yml"], {
		cwd: repoRoot,
	});
	if (shown.code !== 0)
		throw new Error(
			`git show origin/main:docker-compose.yml exited ${shown.code}: ${tail(shown.stderr)}`,
		);
	const mainFile = join(ctx.hostTmp, "compose-origin-main.yml");
	await writeFile(mainFile, shown.stdout);
	// --project-directory pins relative-path (build context) resolution, so the
	// origin/main copy in the host temp dir renders against the same root.
	const before = await compose(
		["--project-directory", repoRoot, "-f", mainFile, "config"],
		undefined,
		60_000,
	);
	const after = await compose(
		["-f", "docker-compose.yml", "config"],
		undefined,
		60_000,
	);
	if (before.code !== 0 || after.code !== 0)
		throw new Error(
			`docker compose config failed (origin/main exit ${before.code}, card exit ${after.code}): ${tail(before.stderr + after.stderr)}`,
		);
	log(
		`origin/main render: ${before.stdout.length} bytes; card render: ${after.stdout.length} bytes`,
	);
	if (before.stdout === after.stdout) return;
	const diff = await run("diff", [
		"-u",
		mainFile,
		join(repoRoot, "docker-compose.yml"),
	]);
	for (const line of (diff.stdout + diff.stderr)
		.split("\n")
		.filter((l) => l !== "")
		.slice(0, 20))
		log(line);
	throw new Error(
		"compose render differs from origin/main with COMPOSE_PROFILES unset (diff above)",
	);
}

async function waitForRegistries(log: Log): Promise<void> {
	const probe = [
		"set -e",
		"ip=$(getent hosts verdaccio | awk 'NR==1{print $1}')",
		'[ -n "$ip" ] || exit 3',
		"curl -fsSk --max-time 5 --resolve registry.npmjs.org:443:$ip https://registry.npmjs.org/ -o /dev/null",
		"curl -fsS --max-time 5 http://reposilite:8080/ -o /dev/null",
		"echo READY",
	].join("; ");
	const deadline = Date.now() + READY_TIMEOUT_MS;
	let last = "no probe ran";
	for (;;) {
		const r = await workerSh(probe, 15_000);
		if (r.code === 0 && r.stdout.includes("READY")) {
			log(
				"verdaccio (TLS via a per-probe --resolve pin) and reposilite reachable from worker-a",
			);
			return;
		}
		last = `exit ${r.code}: ${tail(r.stdout + r.stderr)}`;
		if (Date.now() > deadline)
			throw new Error(
				`mirror registries not ready within ${READY_TIMEOUT_MS / 1000}s; last probe ${last}`,
			);
		await Bun.sleep(2000);
	}
}

async function requireMirrorCa(log: Log): Promise<void> {
	const r = await workerSh(
		"test -f /data/_mirror/ca.pem && echo CA-PRESENT",
		15_000,
	);
	if (r.code !== 0 || !r.stdout.includes("CA-PRESENT"))
		throw new Error(
			"mirror CA missing: worker-a has no /data/_mirror/ca.pem (did mirror-certs complete?)",
		);
	log("mirror CA present in worker-a: /data/_mirror/ca.pem");
}

async function mirrorUp(log: Log): Promise<void> {
	let up = await compose(["up", "-d"], "mirror", UP_TIMEOUT_MS);
	if (up.code !== 0) {
		log(
			`COMPOSE_PROFILES=mirror up -d failed (exit ${up.code}); retrying with --build: ${tail(up.stderr)}`,
		);
		up = await compose(["up", "-d", "--build"], "mirror", BUILD_TIMEOUT_MS);
	}
	if (up.code !== 0)
		throw new Error(
			`COMPOSE_PROFILES=mirror docker compose up -d failed: ${tail(up.stderr)}`,
		);
	log("compose stack up with the mirror profile");
}

async function s1(ctx: Ctx, log: Log): Promise<void> {
	await mirrorUp(log);
	await waitForRegistries(log);
	await requireMirrorCa(log);
	await applyHostsPin(log);

	const warmDir = `${ctx.workerRun}/npm-warm`;
	const warm = await workerSh(
		nodeInstallScript(warmDir, true, "bun"),
		INSTALL_TIMEOUT_MS,
	);
	if (warm.code !== 0)
		throw new Error(
			`warm bun add is-odd@3.0.0 failed: ${tail(warm.stdout + warm.stderr)}`,
		);
	log(`warm install passed: ${warmDir}`);

	const override = await deadUpstreamOverride(ctx.hostTmp, "verdaccio");
	try {
		await recreateService("verdaccio", override, log);
		const ip = await applyHostsPin(log); // recreation may change the IP
		const probe = await workerSh(NPM_DEAD_PROBE, 30_000);
		if (probe.code !== 0)
			throw new Error(
				`dead-upstream control failed at ${ip}: ${tail(probe.stdout + probe.stderr)}`,
			);
		log(probe.stdout.trim());

		const againDir = `${ctx.workerRun}/npm-blocked`;
		const again = await workerSh(
			nodeInstallScript(againDir, true, "bun"),
			INSTALL_TIMEOUT_MS,
		);
		if (again.code !== 0)
			throw new Error(
				`bun add with upstream dead failed (mirror cache did not serve): ${tail(again.stdout + again.stderr)}`,
			);
		log(
			`install from mirror cache passed (upstream unresolvable): ${againDir}`,
		);

		const lock = await workerSh(bunLockScript(againDir), 15_000);
		if (lock.code !== 0)
			throw new Error(
				`bun.lock proof failed: ${tail(lock.stdout + lock.stderr)}`,
			);
		log(lock.stdout.trim());

		const npmDir = `${ctx.workerRun}/npm-pkg-lock`;
		const npm = await workerSh(
			nodeInstallScript(npmDir, true, "npm"),
			INSTALL_TIMEOUT_MS,
		);
		if (npm.code !== 0)
			throw new Error(
				`npm install with upstream dead failed: ${tail(npm.stdout + npm.stderr)}`,
			);
		log(`npm install from mirror cache passed: ${npmDir}`);
		const npmLock = await workerSh(npmLockScript(npmDir), 15_000);
		if (npmLock.code !== 0)
			throw new Error(
				`package-lock.json proof failed: ${tail(npmLock.stdout + npmLock.stderr)}`,
			);
		log(npmLock.stdout.trim());
	} finally {
		await restoreService("verdaccio", log);
	}
}

async function s1g(ctx: Ctx, log: Log): Promise<void> {
	const jdk = await workerSh(ENSURE_JDK, APT_TIMEOUT_MS);
	if (jdk.code !== 0)
		throw new Error(
			`JDK setup inside worker-a failed: ${tail(jdk.stdout + jdk.stderr)}`,
		);
	log(jdk.stdout.trim());
	const dist = await workerSh(ENSURE_GRADLE, GRADLE_TIMEOUT_MS);
	if (dist.code !== 0)
		throw new Error(
			`gradle ${GRADLE_VERSION} setup failed: ${tail(dist.stdout + dist.stderr)}`,
		);
	log(`gradle dist ready: ${WORKER_CACHE}/gradle-${GRADLE_VERSION}`);
	const fixtureDir = `${ctx.workerRun}/gradle-fixture`;
	const fx = await workerSh(gradleFixtureScript(fixtureDir), 15_000);
	if (fx.code !== 0)
		throw new Error(
			`writing the gradle fixture failed: ${tail(fx.stdout + fx.stderr)}`,
		);

	const warmHome = `${ctx.workerRun}/gradle-home-warm`;
	await workerSh(writeGradleInitScript(warmHome), 15_000);
	const warm = await workerSh(
		gradleResolveScript(warmHome, fixtureDir, "-q"),
		GRADLE_TIMEOUT_MS,
	);
	if (warm.code !== 0)
		throw new Error(
			`warm gradle resolve failed: ${tail(warm.stdout + warm.stderr)}`,
		);
	log(`warm resolve passed (live mirror): ${warmHome}`);

	const override = await deadUpstreamOverride(ctx.hostTmp, "reposilite");
	try {
		await recreateService("reposilite", override, log);
		const probe = await workerSh(MAVEN_DEAD_PROBE, 30_000);
		if (probe.code !== 0)
			throw new Error(
				`dead-upstream control failed: ${tail(probe.stdout + probe.stderr)}`,
			);
		log(probe.stdout.trim());

		const coldHome = `${ctx.workerRun}/gradle-home-cold`;
		await workerSh(writeGradleInitScript(coldHome), 15_000);
		const cold = await workerSh(
			gradleResolveScript(coldHome, fixtureDir, "--info"),
			GRADLE_TIMEOUT_MS,
		);
		const out = cold.stdout + cold.stderr;
		if (cold.code !== 0)
			throw new Error(
				`cold gradle resolve failed with upstream dead: ${tail(out)}`,
			);
		const lines = out.split("\n");
		const mirrorDl = lines.filter((l) => /Download.*reposilite:8080/.test(l));
		const centralDl = lines.filter((l) =>
			/Download.*repo\.maven\.apache\.org/.test(l),
		);
		for (const l of mirrorDl.slice(0, 3)) log(l.trim());
		if (mirrorDl.length === 0)
			throw new Error(
				"cold resolve passed but --info shows no artifact downloaded from reposilite — mirror cache not proven",
			);
		if (centralDl.length > 0)
			throw new Error(
				`cold resolve fetched ${centralDl.length} artifact(s) straight from Maven Central`,
			);
		log(
			`cold resolve passed in a fresh GRADLE_USER_HOME: ${mirrorDl.length} artifact(s) from reposilite, ${centralDl.length} from Maven Central`,
		);
	} finally {
		await restoreService("reposilite", log);
	}
}

async function s2(ctx: Ctx, log: Log): Promise<void> {
	try {
		const stop = await compose(
			["--profile", "mirror", "stop", "verdaccio", "reposilite"],
			undefined,
			UP_TIMEOUT_MS,
		);
		if (stop.code !== 0)
			throw new Error(
				`compose --profile mirror stop failed: ${tail(stop.stderr)}`,
			);
		log("stopped verdaccio and reposilite");

		const removal = await workerSh(REMOVAL_SCRIPT, 30_000);
		if (removal.code !== 0)
			throw new Error(
				`managed-wiring removal inside worker-a failed: ${tail(removal.stdout + removal.stderr)}`,
			);
		log(removal.stdout.trim());
		const pinGone = await workerSh(
			`grep -q "${HOSTS_BEGIN}" /etc/hosts && echo PIN-STILL-PRESENT || echo PIN-ABSENT`,
			15_000,
		);
		if (!pinGone.stdout.includes("PIN-ABSENT"))
			throw new Error("hosts pin still present in worker-a after removal");
		log("hosts pin absent, NODE_EXTRA_CA_CERTS unset for the installs below");

		const bunDir = `${ctx.workerRun}/npm-stop-bun`;
		const bun = await workerSh(
			nodeInstallScript(bunDir, false, "bun"),
			INSTALL_TIMEOUT_MS,
		);
		if (bun.code !== 0)
			throw new Error(
				`bun add with mirror stopped failed: ${tail(bun.stdout + bun.stderr)}`,
			);
		log(`bun add through the public registry passed: ${bunDir}`);

		const npmDir = `${ctx.workerRun}/npm-stop-npm`;
		const npm = await workerSh(
			nodeInstallScript(npmDir, false, "npm"),
			INSTALL_TIMEOUT_MS,
		);
		if (npm.code !== 0)
			throw new Error(
				`npm install with mirror stopped failed: ${tail(npm.stdout + npm.stderr)}`,
			);
		log(`npm install through the public registry passed: ${npmDir}`);

		const fixtureDir = `${ctx.workerRun}/gradle-fixture`;
		const stopHome = `${ctx.workerRun}/gradle-home-stop`;
		const gradle = await workerSh(
			gradleResolveScript(stopHome, fixtureDir, "--info"),
			GRADLE_TIMEOUT_MS,
		);
		const out = gradle.stdout + gradle.stderr;
		if (gradle.code !== 0)
			throw new Error(
				`gradle resolve with mirror stopped failed: ${tail(out)}`,
			);
		const viaMirror = out
			.split("\n")
			.filter((l) => /Download.*reposilite:8080/.test(l)).length;
		if (viaMirror > 0)
			throw new Error(
				`gradle resolve touched the stopped mirror (${viaMirror} download lines)`,
			);
		log(
			`gradle resolve through Maven Central passed (0 reposilite downloads): ${stopHome}`,
		);
	} finally {
		const start = await compose(
			["--profile", "mirror", "start", "verdaccio", "reposilite"],
			undefined,
			UP_TIMEOUT_MS,
		);
		if (start.code !== 0)
			log(`WARNING: restarting the mirrors failed: ${tail(start.stderr)}`);
		else log("restarted verdaccio and reposilite (host left as found)");
	}
}

async function s3(_ctx: Ctx, log: Log): Promise<void> {
	const r = await run("docker", [
		"stats",
		"--no-stream",
		"--format",
		"{{.Name}}\t{{.MemUsage}}",
	]);
	if (r.code !== 0) throw new Error(`docker stats failed: ${tail(r.stderr)}`);
	const wanted = ["verdaccio", "reposilite", "mirror-janitor"];
	const rows = r.stdout
		.split("\n")
		.filter((l) => wanted.some((w) => l.includes(w)));
	for (const row of rows) log(row.trim());
	const missing = wanted.filter((w) => !rows.some((row) => row.includes(w)));
	// The janitor exits between its intervals by design; the cache services must report.
	const hard = missing.filter((w) => w !== "mirror-janitor");
	if (hard.length > 0)
		throw new Error(`no docker stats row for: ${hard.join(", ")}`);
	if (missing.includes("mirror-janitor"))
		log("mirror-janitor: not running (interval janitor between runs)");
}

async function s4(ctx: Ctx, log: Log): Promise<void> {
	const dir = process.env.CLIPSHELF_DIR ?? "";
	const cmd = process.env.CLIPSHELF_GRADLE_CMD ?? "";
	const gradleHome = join(ctx.hostTmp, "clipshelf-gradle-home");
	const timings: { label: string; ms: number }[] = [];
	for (const label of ["cold (fresh GRADLE_USER_HOME)", "warm (same home)"]) {
		const t0 = Date.now();
		const r = await run("sh", ["-c", cmd], {
			cwd: dir,
			env: { ...process.env, GRADLE_USER_HOME: gradleHome },
			timeout: GRADLE_TIMEOUT_MS,
		});
		const ms = Date.now() - t0;
		if (r.code !== 0)
			throw new Error(
				`${label} resolve exited ${r.code}: ${tail(r.stdout + r.stderr)}`,
			);
		timings.push({ label, ms });
	}
	for (const { label, ms } of timings)
		log(`${label}: ${(ms / 1000).toFixed(1)}s`);
}

// ---------- runner ----------

type Scenario = {
	id: string;
	label: string;
	enabled: () => boolean;
	skipReason?: string;
	run: (ctx: Ctx, log: Log) => Promise<void>;
};

const scenarios: Scenario[] = [
	{
		id: "S0",
		label: "profile-off compose byte-identical",
		enabled: () => true,
		run: s0,
	},
	{
		id: "S1",
		label: "mirror-served install with dead upstream + lockfile proof",
		enabled: () => true,
		run: s1,
	},
	{
		id: "S1g",
		label: "gradle fixture from mirror cache",
		enabled: () => true,
		run: s1g,
	},
	{
		id: "S2",
		label: "mirror-stopped fallback through public registries",
		enabled: () => true,
		run: s2,
	},
	{
		id: "S3",
		label: "measured container memory",
		enabled: () => true,
		run: s3,
	},
	{
		id: "S4",
		label: "clipshelf gate timing",
		enabled: () =>
			!!process.env.CLIPSHELF_DIR && !!process.env.CLIPSHELF_GRADLE_CMD,
		skipReason: "set CLIPSHELF_DIR and CLIPSHELF_GRADLE_CMD",
		run: s4,
	},
];

export async function runScenarios(
	opts: { only?: string[] } = {},
): Promise<number> {
	const hostTmp = await mkdtemp(join(tmpdir(), "ottr-mirror-accept-"));
	const ctx: Ctx = { hostTmp, workerRun: `${RUN_DIR_PREFIX}${Date.now()}` };
	let failed = 0;
	try {
		for (const s of scenarios) {
			if (opts.only && !opts.only.includes(s.id)) continue;
			if (!s.enabled()) {
				console.log(`SKIP ${s.id} ${s.label}: ${s.skipReason ?? "disabled"}`);
				continue;
			}
			const log: string[] = [];
			const t0 = Date.now();
			try {
				await s.run(ctx, (line) => log.push(line));
				console.log(
					`PASS ${s.id} ${s.label} (${((Date.now() - t0) / 1000).toFixed(1)}s)`,
				);
			} catch (err) {
				failed++;
				console.log(
					`FAIL ${s.id} ${s.label}: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
			for (const line of log) console.log(`  ${line}`);
		}
	} finally {
		await rm(hostTmp, { recursive: true, force: true }).catch(() => {});
		const clean = await workerSh(`rm -rf ${ctx.workerRun}`, 60_000).catch(
			(err: unknown) => ({ code: 1, stdout: "", stderr: String(err) }) as Run,
		);
		if (clean.code !== 0)
			console.log(
				`NOTE: removing ${ctx.workerRun} inside worker-a failed: ${tail(clean.stderr)} (leftover fixture files)`,
			);
	}
	return failed;
}

if (import.meta.main) {
	const failed = await runScenarios();
	if (failed > 0) console.log(`\n${failed} scenario(s) failed`);
	process.exitCode = failed > 0 ? 1 : 0;
}

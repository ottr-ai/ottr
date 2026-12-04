// Host acceptance for the optional package mirror (OTTR-1406).
// Spec: docs/specs/package-mirror.md, section "Acceptance checks".
// Runs on the HOST that operates the compose stack (docker CLI + compose v2);
// a work container has no docker engine. Node/bun stdlib only.
// Usage: bun scripts/package-mirror-acceptance.ts
//
// S0  profile off: `docker compose config` is byte-identical to origin/main.
// S1  the production turn-start wiring (applyMirrorWiring in src/mirror.ts,
//     run inside worker-a) pins the registry and installs the CA, then the
//     mirror serves installs while the npm upstream is dead; lockfiles stay
//     clean (bun.lock + package-lock.json). Must fail before this card.
// S5  demand measurement: one cold npm install and one cold gradle resolve,
//     each counted as client requests plus a mirror-storage byte delta. The
//     spec's demand source for the host.
// S1g gradle fixture: the wiring's init script is the only mirror config and
//     the copyDeps task fetches the jars; then a dead reposilite upstream
//     proves the cache serves in a fresh GRADLE_USER_HOME.
// S2  mirror stopped: the production unwire strips the pin, the system-bundle
//     CA block and the managed files; installs pass through the public
//     registries; mirrors restarted and re-wired afterwards.
// S3  measured memory of verdaccio, reposilite, mirror-janitor.
// S4  optional clipshelf gate timing; needs CLIPSHELF_DIR + CLIPSHELF_GRADLE_CMD.
//
// Dead-upstream override: the one-shot recreations set the service's `dns` to
// 127.0.0.1, so upstream fetches fail instantly while the cache volume and the
// tracked config stay untouched. A negative control (an uncached artifact must
// stop answering) proves the override applied; the scenario fails honestly if
// upstream still answers.
//
// Every mirror state change goes through the production wiring: wireInWorker
// runs applyMirrorWiring from /app/src/mirror.ts inside worker-a (the
// Dockerfile copies src, and the worker daemon makes the same call at turn
// start), and the assertions read only what the wiring reports plus the
// filesystem state it leaves behind. The script itself writes no pin, no CA
// and no init script.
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
// Managed-state contract names from src/mirror.ts. The wiring writes and
// removes these itself; the script only reads them back.
const SYSTEM_CA_BEGIN =
	"# ottr-mirror CA begin (managed by ottr; docs/specs/package-mirror.md)";
const TURN_CA_DIRNAME = ".ottr-mirror";
const GRADLE_INIT_SCRIPT_NAME = "zz-ottr-mirror.gradle";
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

// ---------- the production wiring, run inside worker-a ----------

// The script never writes a pin, a CA or an init script itself: every scenario
// runs applyMirrorWiring from /app/src/mirror.ts inside worker-a and asserts
// on the wiring's own result plus the filesystem state it leaves behind.
type WireResult = { wired: string[]; env: string | null };

async function wireInWorker(home: string, log: Log): Promise<WireResult> {
	// The wiring mkdirs only its own subdirs, so the home must exist first.
	const mk = await workerSh(`mkdir -p ${home}`, 15_000);
	if (mk.code !== 0)
		throw new Error(
			`creating ${home} inside worker-a failed: ${tail(mk.stdout + mk.stderr)}`,
		);
	// Empty env: NODE_EXTRA_CA_CERTS is the only key the wiring sets, and the
	// value it reports is the one every fixture below installs with.
	// The import must stay dynamic: the module loads inside worker-a (a remote
	// container), not in this host process; the specifier only exists there.
	const inline =
		'const spec = "/app/src/mirror.ts"; const m = await import(spec); const env = {}; const r = await m.applyMirrorWiring({ home: ' +
		JSON.stringify(home) +
		", env }); process.stdout.write(JSON.stringify({ wired: r.wired, env: env.NODE_EXTRA_CA_CERTS ?? null }));";
	const r = await compose(
		["exec", "-T", "worker-a", "bun", "-e", inline],
		"mirror",
		120_000,
	);
	if (r.code !== 0)
		throw new Error(
			`applyMirrorWiring failed inside worker-a: ${tail(r.stdout + r.stderr)}`,
		);
	const last = r.stdout.trim().split("\n").pop() ?? "";
	let parsed: { wired?: unknown; env?: unknown };
	try {
		parsed = JSON.parse(last);
	} catch {
		throw new Error(
			`applyMirrorWiring printed no JSON result (got: ${tail(r.stdout)}): ${tail(r.stderr)}`,
		);
	}
	if (!Array.isArray(parsed.wired))
		throw new Error(`applyMirrorWiring result has no wired list: ${last}`);
	const wired = parsed.wired.map(String);
	const env = typeof parsed.env === "string" ? parsed.env : null;
	log(
		`wiring (${home}): wired=[${wired.join(", ")}] NODE_EXTRA_CA_CERTS=${env ?? "unset"}`,
	);
	return { wired, env };
}

// $HOME inside worker-a (the home the daemon and the wiring share).
async function workerHome(): Promise<string> {
	const r = await workerSh("echo $HOME", 15_000);
	const home = r.stdout.trim().split("\n")[0] ?? "";
	if (r.code !== 0 || home === "")
		throw new Error(
			`resolving $HOME inside worker-a failed: ${tail(r.stdout + r.stderr)}`,
		);
	return home;
}

type WiringState = {
	pin: boolean;
	systemCa: boolean;
	gradleInit: boolean;
	mavenSettings: boolean;
};

// Filesystem proof inside worker-a, read straight from the state the wiring
// manages: the hosts pin, the system CA bundle block, the per-home managed
// files (gradle init script at <home>/.gradle/init.d, maven settings.xml).
async function workerWiringState(home: string): Promise<WiringState> {
	const script = [
		`p=0; grep -q "${HOSTS_BEGIN}" /etc/hosts 2>/dev/null && p=1`,
		`c=0; grep -q "${SYSTEM_CA_BEGIN}" /etc/ssl/certs/ca-certificates.crt 2>/dev/null && c=1`,
		`g=0; [ -f ${home}/.gradle/init.d/${GRADLE_INIT_SCRIPT_NAME} ] && g=1`,
		`m=0; [ -f ${home}/.m2/settings.xml ] && m=1`,
		'echo "pin=$p systemCa=$c gradleInit=$g mavenSettings=$m"',
	].join("; ");
	const r = await workerSh(script, 15_000);
	if (r.code !== 0)
		throw new Error(
			`reading the wiring state inside worker-a failed: ${tail(r.stdout + r.stderr)}`,
		);
	const m = /pin=(\d) systemCa=(\d) gradleInit=(\d) mavenSettings=(\d)/.exec(
		r.stdout,
	);
	if (!m)
		throw new Error(
			`wiring state probe answered nothing usable: ${tail(r.stdout)}`,
		);
	return {
		pin: m[1] === "1",
		systemCa: m[2] === "1",
		gradleInit: m[3] === "1",
		mavenSettings: m[4] === "1",
	};
}

function expectState(
	what: string,
	got: WiringState,
	want: Partial<WiringState>,
): void {
	for (const [key, value] of Object.entries(want) as [
		keyof WiringState,
		boolean,
	][]) {
		if (got[key] !== value)
			throw new Error(
				`${what}: expected ${key} ${value ? "present" : "absent"}, found it ${got[key] ? "present" : "absent"}`,
			);
	}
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
// ca is the wiring-set NODE_EXTRA_CA_CERTS value; null unsets it (public path).
function nodeInstallScript(
	dir: string,
	ca: string | null | undefined,
	client: "bun" | "npm",
): string {
	const caEnv =
		ca === null || ca === undefined
			? "-u NODE_EXTRA_CA_CERTS"
			: `NODE_EXTRA_CA_CERTS=${ca}`;
	const env = `${caEnv} HOME=${dir}/home`;
	const install =
		client === "bun"
			? "bun add is-odd@3.0.0"
			: "npm install is-odd@3.0.0 --no-audit --no-fund";
	return `set -e; mkdir -p ${dir}/home; cd ${dir}; printf '{"name":"fixture-npm","version":"1.0.0"}\\n' > package.json; env ${env} ${install}`;
}

// S5 demand fixture: a package nothing else in this script installs, so the
// run's fetches are honest demand. --verbose makes the client's registry
// request lines countable.
function npmDemandScript(dir: string, ca: string | null): string {
	const caEnv =
		ca === null ? "-u NODE_EXTRA_CA_CERTS" : `NODE_EXTRA_CA_CERTS=${ca}`;
	return `set -e; mkdir -p ${dir}/home; cd ${dir}; printf '{"name":"fixture-npm-demand","version":"1.0.0"}\\n' > package.json; env HOME=${dir}/home ${caEnv} npm install once@1.4.0 --verbose --no-audit --no-fund`;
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

function gradleFixtureScript(dir: string): string {
	return [
		"set -e",
		`rm -rf ${dir}; mkdir -p ${dir}`,
		`cd ${dir}`,
		`printf "rootProject.name = 'ottr-mirror-acceptance'\\n" > settings.gradle`,
		"cat > build.gradle <<'EOF'",
		"plugins { id 'java' }",
		"repositories { mavenCentral() }",
		"dependencies { implementation 'junit:junit:4.13.2' }",
		"tasks.register('copyDeps', Copy) { from configurations.runtimeClasspath; into layout.projectDirectory.dir('libs') }",
		"EOF",
	].join("\n");
}

// Runs gradle with the wiring's init script as the only mirror config:
// GRADLE_USER_HOME points at <home>/.gradle, where wireInWorker wrote it. The
// project state is wiped first, so each run must fetch its artifacts again.
function gradleResolveScript(
	home: string,
	fixtureDir: string,
	flags: string,
): string {
	return [
		"set -e",
		`rm -rf ${fixtureDir}/libs ${fixtureDir}/build ${fixtureDir}/.gradle`,
		`cd ${fixtureDir}`,
		`env -u NODE_EXTRA_CA_CERTS GRADLE_USER_HOME=${home}/.gradle ${WORKER_CACHE}/gradle-${GRADLE_VERSION}/bin/gradle --no-daemon --console=plain ${flags} copyDeps`,
	].join("; ");
}

// The resolve must fetch artifacts, not run a report: the jar in libs/ is the
// proof (each run wipes libs first, so a leftover jar cannot fake a pass).
async function expectJar(fixtureDir: string, label: string): Promise<void> {
	const r = await workerSh(
		`test -f ${fixtureDir}/libs/junit-4.13.2.jar && echo JAR-PRESENT`,
		15_000,
	);
	if (!r.stdout.includes("JAR-PRESENT"))
		throw new Error(
			`${label} copyDeps produced no libs/junit-4.13.2.jar — nothing was fetched`,
		);
}

const ENSURE_JDK =
	"set -e; command -v java >/dev/null 2>&1 || { apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends openjdk-21-jdk-headless; }; command -v unzip >/dev/null 2>&1 || { DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends unzip; }; java -version 2>&1 | head -1";

const ENSURE_GRADLE = `set -e; mkdir -p ${WORKER_CACHE}; cd ${WORKER_CACHE}; [ -f gradle-${GRADLE_VERSION}-bin.zip ] || curl -fsSL --max-time 300 -o gradle-${GRADLE_VERSION}-bin.zip https://services.gradle.org/distributions/gradle-${GRADLE_VERSION}-bin.zip; [ -d gradle-${GRADLE_VERSION} ] || unzip -q gradle-${GRADLE_VERSION}-bin.zip; ./gradle-${GRADLE_VERSION}/bin/gradle --version | head -2`;

// ---------- demand measurement helpers (S5) ----------

async function ensureGradleToolchain(log: Log): Promise<void> {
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
}

// Byte size of a path inside a mirror container. When `du -b` is missing
// (busybox), `du -sk` answers in KiB and is scaled back to bytes.
async function duBytes(
	service: "verdaccio" | "reposilite",
	path: string,
): Promise<number> {
	const r = await compose(
		[
			"exec",
			"-T",
			service,
			"sh",
			"-c",
			`if b=$(du -sb ${path} 2>/dev/null) && [ -n "$b" ]; then echo "$b" | cut -f1; else du -sk ${path} 2>/dev/null | awk '{print $1 * 1024}'; fi`,
		],
		"mirror",
		30_000,
	);
	if (r.code !== 0)
		throw new Error(
			`du ${path} in ${service} failed: ${tail(r.stdout + r.stderr)}`,
		);
	const bytes = Number.parseInt(r.stdout.trim(), 10);
	if (!Number.isFinite(bytes) || bytes < 0)
		throw new Error(
			`du ${path} in ${service} answered nothing usable: ${tail(r.stdout)}`,
		);
	return bytes;
}

// The demand window opens at the last log line reposilite wrote.
async function reposiliteLogMarker(): Promise<string> {
	const r = await compose(
		["logs", "--timestamps", "--tail", "1", "reposilite"],
		"mirror",
		30_000,
	);
	if (r.code !== 0 || r.stdout.trim() === "") return "";
	return /^(\S+)\s/.exec(r.stdout.trim())?.[1] ?? "";
}

// GET requests reposilite answered after the marker (central paths only, so
// no unrelated endpoint inflates the count). RFC3339 timestamps of one length
// sort lexicographically.
async function reposiliteCentralGetsSince(marker: string): Promise<number> {
	const r = await compose(
		["logs", "--timestamps", "reposilite"],
		"mirror",
		60_000,
	);
	if (r.code !== 0)
		throw new Error(`compose logs reposilite failed: ${tail(r.stderr)}`);
	const gets = r.stdout.split("\n").filter((l) => /\bGET \/central\//.test(l));
	if (marker === "") return gets.length;
	return gets.filter((l) => l.slice(0, marker.length) > marker).length;
}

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
	const home = await workerHome();

	// The production wiring pins the registry and installs the CA itself;
	// nothing in this script writes either.
	const wire = await wireNpmInWorker(home, log);
	expectState("after wiring", await workerWiringState(home), {
		pin: true,
		systemCa: true,
		gradleInit: true,
		mavenSettings: true,
	});
	log(
		"hosts pin, system-bundle CA block, gradle init script and maven settings.xml present (all wiring-written)",
	);

	await warmInstalls(ctx, wire.env, log);

	const override = await deadUpstreamOverride(ctx.hostTmp, "verdaccio");
	try {
		await recreateService("verdaccio", override, log);
		// Re-running the wiring is the production reaction to a recreated
		// container: it resolves the new IP and re-pins by itself.
		const ip = await serviceIp("verdaccio", log);
		const rewire = await wireNpmInWorker(home, log);
		const pinned = (
			await workerSh(
				`grep -A1 "^${HOSTS_BEGIN}" /etc/hosts | awk '$2 == "registry.npmjs.org" {print $1}' | tail -1`,
				15_000,
			)
		).stdout.trim();
		if (pinned !== ip)
			throw new Error(
				`the re-wiring pinned registry.npmjs.org to ${pinned || "nothing"}, verdaccio answers at ${ip}`,
			);
		log(`re-wiring re-pinned registry.npmjs.org -> ${ip}`);

		await blockedInstallsAndProofs(ctx, rewire.env, log);

		await unwireAndAssert(home, log);
	} finally {
		// Leave the host as the daemon keeps it: mirrors up, wiring applied.
		await restoreService("verdaccio", log);
		await restoreService("reposilite", log);
		const final = await wireInWorker(home, log).catch((err: unknown) => {
			log(
				`WARNING: the final re-wiring failed: ${err instanceof Error ? err.message : String(err)}`,
			);
			return null;
		});
		if (final)
			log(
				`final host state: wired=[${final.wired.join(", ")}] NODE_EXTRA_CA_CERTS=${final.env ?? "unset"}`,
			);
	}
}

/** Runs the production wiring in worker-a and asserts npm came out wired. */
async function wireNpmInWorker(home: string, log: Log): Promise<WireResult> {
	const wire = await wireInWorker(home, log);
	if (!wire.wired.includes("npm"))
		throw new Error(
			`applyMirrorWiring did not wire npm (wired: ${wire.wired.join(", ") || "nothing"})`,
		);
	const caFile = `${home}/${TURN_CA_DIRNAME}/ca.pem`;
	if (wire.env !== caFile)
		throw new Error(
			`the wiring set NODE_EXTRA_CA_CERTS=${wire.env ?? "unset"}, expected ${caFile}`,
		);
	return wire;
}

async function warmInstalls(
	ctx: Ctx,
	caEnv: string | null | undefined,
	log: Log,
): Promise<void> {
	const warmDir = `${ctx.workerRun}/npm-warm`;
	const warm = await workerSh(
		nodeInstallScript(warmDir, caEnv, "bun"),
		INSTALL_TIMEOUT_MS,
	);
	if (warm.code !== 0)
		throw new Error(
			`warm bun add is-odd@3.0.0 failed: ${tail(warm.stdout + warm.stderr)}`,
		);
	log(`warm install passed with the wiring-set CA: ${warmDir}`);

	const warmNpmDir = `${ctx.workerRun}/npm-warm-npm`;
	const warmNpm = await workerSh(
		nodeInstallScript(warmNpmDir, caEnv, "npm"),
		INSTALL_TIMEOUT_MS,
	);
	if (warmNpm.code !== 0)
		throw new Error(
			`warm npm install is-odd@3.0.0 failed: ${tail(warmNpm.stdout + warmNpm.stderr)}`,
		);
	log(`warm npm install passed with the wiring-set CA: ${warmNpmDir}`);
}

async function blockedInstallsAndProofs(
	ctx: Ctx,
	caEnv: string | null | undefined,
	log: Log,
): Promise<void> {
	const probe = await workerSh(NPM_DEAD_PROBE, 30_000);
	if (probe.code !== 0)
		throw new Error(
			`dead-upstream control failed: ${tail(probe.stdout + probe.stderr)}`,
		);
	log(probe.stdout.trim());

	const againDir = `${ctx.workerRun}/npm-blocked`;
	const again = await workerSh(
		nodeInstallScript(againDir, caEnv, "bun"),
		INSTALL_TIMEOUT_MS,
	);
	if (again.code !== 0)
		throw new Error(
			`bun add with upstream dead failed (mirror cache did not serve): ${tail(again.stdout + again.stderr)}`,
		);
	log(`install from mirror cache passed (upstream unresolvable): ${againDir}`);

	const lock = await workerSh(bunLockScript(againDir), 15_000);
	if (lock.code !== 0)
		throw new Error(
			`bun.lock proof failed: ${tail(lock.stdout + lock.stderr)}`,
		);
	log(lock.stdout.trim());

	const npmDir = `${ctx.workerRun}/npm-pkg-lock`;
	const npm = await workerSh(
		nodeInstallScript(npmDir, caEnv, "npm"),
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
}

/** Stops both mirrors and asserts the production unwire stripped its state. */
async function unwireAndAssert(home: string, log: Log): Promise<void> {
	await restoreService("verdaccio", log);
	const stop = await compose(
		["--profile", "mirror", "stop", "verdaccio", "reposilite"],
		undefined,
		UP_TIMEOUT_MS,
	);
	if (stop.code !== 0)
		throw new Error(
			`compose --profile mirror stop failed: ${tail(stop.stderr)}`,
		);
	const unwire = await wireInWorker(home, log);
	if (unwire.wired.length > 0)
		throw new Error(
			`the wiring still wired ${unwire.wired.join(", ")} with both mirrors stopped`,
		);
	expectState("after unwiring", await workerWiringState(home), {
		pin: false,
		systemCa: false,
		gradleInit: false,
		mavenSettings: false,
	});
	log(
		"unwiring stripped the hosts pin, the system-bundle CA block and the managed files",
	);
}

async function s1g(ctx: Ctx, log: Log): Promise<void> {
	await ensureGradleToolchain(log);
	const fixtureDir = `${ctx.workerRun}/gradle-fixture`;
	const fx = await workerSh(gradleFixtureScript(fixtureDir), 15_000);
	if (fx.code !== 0)
		throw new Error(
			`writing the gradle fixture failed: ${tail(fx.stdout + fx.stderr)}`,
		);

	// The wiring's init script is the only mirror configuration the resolve
	// sees: no script-side copy of it exists anywhere.
	const warmHome = `${ctx.workerRun}/gradle-home`;
	const warmWire = await wireInWorker(warmHome, log);
	if (!warmWire.wired.includes("gradle"))
		throw new Error(
			`the wiring did not wire gradle for ${warmHome} (wired: ${warmWire.wired.join(", ") || "nothing"})`,
		);
	expectState("gradle fixture home", await workerWiringState(warmHome), {
		gradleInit: true,
	});
	const warm = await workerSh(
		gradleResolveScript(warmHome, fixtureDir, ""),
		GRADLE_TIMEOUT_MS,
	);
	if (warm.code !== 0)
		throw new Error(
			`warm gradle copyDeps failed: ${tail(warm.stdout + warm.stderr)}`,
		);
	await expectJar(fixtureDir, "warm");
	log(`warm copyDeps fetched junit through the wiring's init script`);

	const override = await deadUpstreamOverride(ctx.hostTmp, "reposilite");
	try {
		await recreateService("reposilite", override, log);
		const probe = await workerSh(MAVEN_DEAD_PROBE, 30_000);
		if (probe.code !== 0)
			throw new Error(
				`dead-upstream control failed: ${tail(probe.stdout + probe.stderr)}`,
			);
		log(probe.stdout.trim());

		// Fresh GRADLE_USER_HOME: the wiring rewrites its init script there,
		// and the jars must come out of the reposilite cache, not Central.
		const coldHome = `${ctx.workerRun}/gradle-home-cold`;
		const coldWire = await wireInWorker(coldHome, log);
		if (!coldWire.wired.includes("gradle"))
			throw new Error(
				`the wiring did not wire gradle for ${coldHome} (wired: ${coldWire.wired.join(", ") || "nothing"})`,
			);
		const cold = await workerSh(
			gradleResolveScript(coldHome, fixtureDir, "--info"),
			GRADLE_TIMEOUT_MS,
		);
		const out = cold.stdout + cold.stderr;
		if (cold.code !== 0)
			throw new Error(
				`cold gradle copyDeps failed with upstream dead: ${tail(out)}`,
			);
		await expectJar(fixtureDir, "cold");
		const lines = out.split("\n");
		const mirrorDl = lines.filter((l) => /Download.*reposilite:8080/.test(l));
		const centralDl = lines.filter((l) =>
			/Download.*repo\.maven\.apache\.org/.test(l),
		);
		for (const l of mirrorDl.slice(0, 3)) log(l.trim());
		if (mirrorDl.length === 0)
			throw new Error(
				"cold copyDeps passed but --info shows no artifact downloaded from reposilite — mirror cache not proven",
			);
		if (centralDl.length > 0)
			throw new Error(
				`cold copyDeps fetched ${centralDl.length} artifact(s) straight from Maven Central`,
			);
		log(
			`cold copyDeps passed in a fresh GRADLE_USER_HOME: ${mirrorDl.length} artifact(s) from reposilite, ${centralDl.length} from Maven Central`,
		);
	} finally {
		await restoreService("reposilite", log);
	}
}

// S5 (the spec's demand source): measure what one cold npm install and one
// cold maven resolve ask the mirror for — client request counts and the
// storage bytes each pull into the mirror containers.
async function s5(ctx: Ctx, log: Log): Promise<void> {
	const home = await workerHome();
	const wire = await wireInWorker(home, log);
	if (!wire.wired.includes("npm"))
		throw new Error(
			`the wiring did not wire npm (wired: ${wire.wired.join(", ") || "nothing"})`,
		);

	// npm: one cold fixture install, counted at the client and in verdaccio's
	// storage (the npm cache lives in that container, not in worker-a).
	const npmBefore = await duBytes("verdaccio", "/verdaccio/storage");
	const demandDir = `${ctx.workerRun}/npm-demand`;
	const inst = await workerSh(
		npmDemandScript(demandDir, wire.env),
		INSTALL_TIMEOUT_MS,
	);
	if (inst.code !== 0)
		throw new Error(
			`cold npm install once@1.4.0 failed: ${tail(inst.stdout + inst.stderr)}`,
		);
	const npmAfter = await duBytes("verdaccio", "/verdaccio/storage");
	const fetches = (inst.stdout + inst.stderr)
		.split("\n")
		.filter((l) => /http fetch GET/.test(l));
	const tarballs = fetches.filter((l) => /\.tgz/.test(l));
	if (fetches.length === 0)
		throw new Error(
			"npm --verbose shows no http fetch GET lines — the client asked the registry for nothing",
		);
	log(
		`S5: npm requests=${fetches.length} (tarballs=${tarballs.length}) npm bytes=${npmBefore} -> ${npmAfter} (+${npmAfter - npmBefore})`,
	);

	// maven: the same shape for the gradle resolve, counted in reposilite's
	// logs (requests) and its data volume (bytes).
	await ensureGradleToolchain(log);
	const fixtureDir = `${ctx.workerRun}/gradle-fixture-demand`;
	const fx = await workerSh(gradleFixtureScript(fixtureDir), 15_000);
	if (fx.code !== 0)
		throw new Error(
			`writing the demand gradle fixture failed: ${tail(fx.stdout + fx.stderr)}`,
		);
	const demandHome = `${ctx.workerRun}/gradle-home-demand`;
	const demandWire = await wireInWorker(demandHome, log);
	if (!demandWire.wired.includes("gradle"))
		throw new Error(
			`the wiring did not wire gradle for ${demandHome} (wired: ${demandWire.wired.join(", ") || "nothing"})`,
		);
	const marker = await reposiliteLogMarker();
	const mavenBefore = await duBytes("reposilite", "/app/data");
	const resolve = await workerSh(
		gradleResolveScript(demandHome, fixtureDir, ""),
		GRADLE_TIMEOUT_MS,
	);
	if (resolve.code !== 0)
		throw new Error(
			`demand gradle copyDeps failed: ${tail(resolve.stdout + resolve.stderr)}`,
		);
	const mavenAfter = await duBytes("reposilite", "/app/data");
	const gets = await reposiliteCentralGetsSince(marker);
	if (gets === 0)
		throw new Error(
			"reposilite logged no GET /central/ requests during the resolve — nothing was demanded",
		);
	log(
		`S5: maven requests=${gets} maven bytes=${mavenBefore} -> ${mavenAfter} (+${mavenAfter - mavenBefore})`,
	);
}

async function s2(ctx: Ctx, log: Log): Promise<void> {
	const home = await workerHome();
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

		// Production unwire: with both probes dead, the wiring strips the pin,
		// the system-bundle block and its managed files itself.
		const unwire = await wireInWorker(home, log);
		if (unwire.wired.length > 0)
			throw new Error(
				`the wiring still wired ${unwire.wired.join(", ")} with both mirrors stopped`,
			);
		expectState("after unwiring", await workerWiringState(home), {
			pin: false,
			systemCa: false,
			gradleInit: false,
			mavenSettings: false,
		});
		log(
			"unwiring stripped the hosts pin, the system-bundle CA block and the managed files; installs below run without NODE_EXTRA_CA_CERTS",
		);

		const bunDir = `${ctx.workerRun}/npm-stop-bun`;
		const bun = await workerSh(
			nodeInstallScript(bunDir, null, "bun"),
			INSTALL_TIMEOUT_MS,
		);
		if (bun.code !== 0)
			throw new Error(
				`bun add with mirror stopped failed: ${tail(bun.stdout + bun.stderr)}`,
			);
		log(`bun add through the public registry passed: ${bunDir}`);

		const npmDir = `${ctx.workerRun}/npm-stop-npm`;
		const npm = await workerSh(
			nodeInstallScript(npmDir, null, "npm"),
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
				`gradle copyDeps with mirror stopped failed: ${tail(out)}`,
			);
		const viaMirror = out
			.split("\n")
			.filter((l) => /Download.*reposilite:8080/.test(l)).length;
		if (viaMirror > 0)
			throw new Error(
				`gradle resolve touched the stopped mirror (${viaMirror} download lines)`,
			);
		log(
			`gradle copyDeps through Maven Central passed (0 reposilite downloads): ${stopHome}`,
		);
	} finally {
		const start = await compose(
			["--profile", "mirror", "start", "verdaccio", "reposilite"],
			undefined,
			UP_TIMEOUT_MS,
		);
		if (start.code !== 0)
			log(`WARNING: restarting the mirrors failed: ${tail(start.stderr)}`);
		else log("restarted verdaccio and reposilite");
		// Re-wire like S1's restore, so the host stays in the wired state.
		const final = await wireInWorker(home, log).catch((err: unknown) => {
			log(
				`WARNING: the final re-wiring failed: ${err instanceof Error ? err.message : String(err)}`,
			);
			return null;
		});
		if (final)
			log(
				`final host state: wired=[${final.wired.join(", ")}] NODE_EXTRA_CA_CERTS=${final.env ?? "unset"}`,
			);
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
		id: "S5",
		label: "demand measurement: npm + maven requests and storage bytes",
		enabled: () => true,
		run: s5,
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
			const skip = skipReason(s, opts);
			if (skip !== null) {
				console.log(`SKIP ${s.id} ${s.label}: ${skip}`);
				continue;
			}
			if (await runOne(s, ctx)) failed++;
		}
	} finally {
		await cleanup(ctx);
	}
	return failed;
}

function skipReason(
	s: (typeof scenarios)[number],
	opts: { only?: string[] },
): string | null {
	if (opts.only && !opts.only.includes(s.id)) return "not selected";
	if (!s.enabled()) return s.skipReason ?? "disabled";
	return null;
}

/** Runs one scenario, printing its buffered log after the PASS/FAIL header. */
async function runOne(
	s: (typeof scenarios)[number],
	ctx: Ctx,
): Promise<boolean> {
	const log: string[] = [];
	const t0 = Date.now();
	try {
		await s.run(ctx, (line) => log.push(line));
		console.log(
			`PASS ${s.id} ${s.label} (${((Date.now() - t0) / 1000).toFixed(1)}s)`,
		);
		return false;
	} catch (err) {
		console.log(
			`FAIL ${s.id} ${s.label}: ${err instanceof Error ? err.message : String(err)}`,
		);
		return true;
	} finally {
		for (const line of log) console.log(`  ${line}`);
	}
}

async function cleanup(ctx: Ctx): Promise<void> {
	const hostTmp = ctx.hostTmp;
	await rm(hostTmp, { recursive: true, force: true }).catch(() => {});
	const clean = await workerSh(`rm -rf ${ctx.workerRun}`, 60_000).catch(
		(err: unknown) => ({ code: 1, stdout: "", stderr: String(err) }) as Run,
	);
	if (clean.code !== 0)
		console.log(
			`NOTE: removing ${ctx.workerRun} inside worker-a failed: ${tail(clean.stderr)} (leftover fixture files)`,
		);
}

if (import.meta.main) {
	const failed = await runScenarios();
	if (failed > 0) console.log(`\n${failed} scenario(s) failed`);
	process.exitCode = failed > 0 ? 1 : 0;
}

// Pins compose and CI infrastructure shape: BuildKit isolation and disposable
// PostgreSQL tests. These checks do not prove container or database behavior.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// biome-ignore lint/suspicious/noExplicitAny: compose YAML has no schema in this repo
type Service = Record<string, any>;

const composePath = new URL("../docker-compose.yml", import.meta.url);
const composeText = readFileSync(composePath, "utf8");
// biome-ignore lint/suspicious/noExplicitAny: see Service
const compose = Bun.YAML.parse(composeText) as Record<string, any>;
const services = compose.services as Record<string, Service>;
const workerA = svc("worker-a");
const xWorker = compose["x-worker"] as Service;
const buildkit = svc("buildkit");
const buildkitCerts = svc("buildkit-certs");
const server = svc("server");
const postgresTest = svc("postgres-test");
const alate = svc("alate");
const postgresTestImage =
	"docker.io/library/postgres:19.0@sha256:4ea94de574c17f0372722806c949757050fbb1cd7648410fe45d6bba275cc00e";
const ci = Bun.YAML.parse(
	readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"),
) as { jobs: { check: Service; "root-tests": Service } };
const ciCheck = ci.jobs.check;
const ciRootTests = ci.jobs["root-tests"];

test("the graphics device reaches a worker only through the file that a host includes (OTTR-1696)", () => {
	const gpuPath = new URL("../docker-compose.gpu.yml", import.meta.url);
	expect(Bun.YAML.parse(readFileSync(gpuPath, "utf8"))).toEqual({
		services: {
			gpu: {
				devices: ["/dev/dxg:/dev/dxg"],
				volumes: ["/usr/lib/wsl:/usr/lib/wsl:ro"],
				// biome-ignore lint/suspicious/noTemplateCurlyInString: a compose default
				environment: { OTTR_GPU_PROJECTS: "${OTTR_GPU_PROJECTS:-}" },
			},
		},
	});
	expect(composeText).not.toMatch(/dxg|docker-compose\.gpu/);
});

test("the root suite's git trust names exactly the mounted checkout (OTTR-1573 send-back)", () => {
	// The uid-0 docker run needs git to accept the runner-owned checkout mounted
	// at /src, and it must trust nothing more: the suite's temp fixtures stay
	// foreign-owned on purpose, and worktree.test.ts's foreign-UID control needs
	// git to refuse them even inside this container.
	const runSteps = (ciRootTests.steps as Service[]).filter(
		(s) => typeof s?.run === "string",
	);
	const suiteStep = runSteps.find((s) =>
		(s.run as string).includes("bun test"),
	);
	expect(suiteStep).toBeDefined();
	const script = suiteStep?.run as string;
	expect(script).toContain('GIT_CONFIG_VALUE_0="/src"');
	expect(script).not.toContain('GIT_CONFIG_VALUE_0="*"');
	expect(script).toContain("GIT_CONFIG_KEY_0=safe.directory");
});

/** A compose service that must exist: a missing sidecar service fails the pin loudly. */
function svc(name: string): Service {
	const s = compose.services[name];
	if (s === undefined) throw new Error(`compose service missing: ${name}`);
	return s;
}

const workerDockerfile = readFileSync(
	new URL("../Dockerfile.worker", import.meta.url),
	"utf8",
);
const workersDoc = readFileSync(
	new URL("../docs/WORKERS.md", import.meta.url),
	"utf8",
);

describe("the buildkit sidecar compose shape", () => {
	test("both sidecar services sit behind the build profile", () => {
		expect(buildkit.profiles).toContain("build");
		expect(buildkitCerts.profiles).toContain("build");
	});

	test("no service runs privileged", () => {
		for (const [name, service] of Object.entries(services)) {
			expect(service.privileged, `service ${name}`).toBeUndefined();
		}
	});

	test("the compose file never names docker.sock", () => {
		expect(composeText.includes("docker.sock")).toBe(false);
	});

	test("the sidecar publishes no port", () => {
		expect(buildkit.ports).toBeUndefined();
		expect(buildkitCerts.ports).toBeUndefined();
	});

	test("network isolation: workers reach buildkit, the server never does", () => {
		expect(buildkit.networks).toEqual(["buildkit"]);
		expect(Object.keys(server.networks)).toEqual(["default"]);
		expect(workerA.networks).toContain("default");
		expect(workerA.networks).toContain("buildkit");
		expect(Object.keys(compose.networks)).toContain("buildkit");
		expect(compose.networks.buildkit.internal).toBeUndefined();
	});

	test("cert separation: workers hold only the client cert and CA, read-only", () => {
		const daemonMounts = ["buildkit-daemon-certs", "buildkit-config"];
		const workerVolumes = workerA.volumes as string[];
		expect(workerVolumes).toContain(
			"buildkit-client-certs:/certs/buildkit/client:ro",
		);
		expect(workerVolumes).toContain("buildkit-ca:/certs/buildkit/ca:ro");
		for (const volume of workerVolumes) {
			for (const forbidden of daemonMounts) {
				expect(
					volume.includes(forbidden),
					`${volume} mounts ${forbidden}`,
				).toBe(false);
			}
		}
		const buildkitVolumes = buildkit.volumes as string[];
		expect(buildkitVolumes).toContain("buildkit-daemon-certs:/certs/daemon:ro");
		expect(buildkitVolumes).toContain("buildkit-ca:/certs/ca:ro");
		expect(buildkitVolumes).toContain("buildkit-config:/config:ro");
		expect(buildkitVolumes.some((v) => v.startsWith("buildkit-state:"))).toBe(
			true,
		);
		const env = xWorker.environment as Record<string, string>;
		for (const key of [
			"BUILDKIT_HOST",
			"BUILDKIT_TLS_CA",
			"BUILDKIT_TLS_CERT",
			"BUILDKIT_TLS_KEY",
		]) {
			expect(env[key]).toMatch(/^\$\{[^:}]+:-\}$/);
		}
	});

	test("the daemon answers mTLS on tcp 1234 with the docs' container mode", () => {
		const command = buildkit.command as string[];
		for (const flag of [
			"--tlscacert",
			"--tlscert",
			"--tlskey",
			"tcp://0.0.0.0:1234",
			"/config/buildkitd.toml",
		]) {
			expect(command).toContain(flag);
		}
		expect(command.join(" ")).not.toContain("--oci-worker-no-process-sandbox");
		expect(buildkit.security_opt).toEqual([
			"seccomp=unconfined",
			"apparmor=unconfined",
			"systempaths=unconfined",
		]);
	});

	test("the daemon image is digest-pinned", () => {
		expect(buildkit.image).toMatch(
			/^moby\/buildkit:v0\.\d+\.\d+-rootless@sha256:[0-9a-f]{64}$/,
		);
	});

	test("the daemon runs under memory and cpu limits with a cache cap", () => {
		expect(typeof buildkit.mem_limit).toBe("string");
		expect((buildkit.mem_limit as string).length).toBeGreaterThan(0);
		expect(typeof buildkit.cpus).toBe("string");
		expect((buildkit.cpus as string).length).toBeGreaterThan(0);
		expect(composeText).toContain(
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal buildkitd config line, not a TS template
			'maxUsedSpace = "${OTTR_BUILDKIT_CACHE_CAP:-20GB}"',
		);
		expect(composeText).toContain("gcpolicy");
		expect(composeText).toContain("gc = true");
		// gcpolicy is an ARRAY of tables in buildkitd's config (upstream
		// docs/buildkitd.toml.md); the single-table form is not the documented shape.
		expect(composeText).toContain("[[worker.oci.gcpolicy]]");
		// The daemon reads the config as uid 1000; a 0600 root file would stop it
		// with "failed to load config from /config/buildkitd.toml".
		expect(composeText).toContain("chmod 0444 /config/buildkitd.toml");
	});

	test("the worker image installs a pinned, checksummed buildctl", () => {
		for (const line of [
			"ARG BUILDKIT_VERSION=",
			"ARG BUILDKIT_SHA256_AMD64=",
			"ARG BUILDKIT_SHA256_ARM64=",
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal Dockerfile ARG expansion, not a TS template
			"buildkit-v${BUILDKIT_VERSION}.linux-${BUILDKIT_ARCH}.tar.gz",
			"sha256sum -c -",
			"buildctl --version",
			"ARG OPENSSL_VERSION=3.5.10-1~deb13u1",
		]) {
			expect(workerDockerfile).toContain(line);
		}
		// biome-ignore lint/suspicious/noTemplateCurlyInString: literal Dockerfile ARG expansion, not a TS template
		expect(workerDockerfile).toContain('"openssl=${OPENSSL_VERSION}" \\');
	});

	test("docs/WORKERS.md documents image builds in turns", () => {
		for (const text of [
			"## Image builds in turns",
			"COMPOSE_PROFILES=build",
			"buildctl --tlscacert",
			"cannot run containers",
			"podman inside the Firecracker VM",
		]) {
			expect(workersDoc).toContain(text);
		}
	});
});

describe("the PostgreSQL test infrastructure shape", () => {
	test("compose gates disposable data behind pgtest without a host port", () => {
		expect(postgresTest.profiles).toEqual(["pgtest"]);
		expect(postgresTest.tmpfs).toEqual(["/var/lib/postgresql"]);
		expect(postgresTest.volumes).toBeUndefined();
		expect(postgresTest.ports).toBeUndefined();
		expect(postgresTest.network_mode).toBeUndefined();
		expect(postgresTest.networks).toEqual(["default"]);
		expect(Object.keys(server.networks)).toContain("default");
		for (const name of ["worker-a", "worker-b"]) {
			expect(svc(name).networks).toContain("default");
		}
	});

	test("compose uses trust only for the isolated test database", () => {
		expect(postgresTest.environment).toEqual({
			POSTGRES_HOST_AUTH_METHOD: "trust",
			POSTGRES_DB: "postgres",
		});
		expect(postgresTest.healthcheck).toEqual({
			test: ["CMD", "pg_isready", "-U", "postgres", "-d", "postgres"],
			interval: "5s",
			timeout: "5s",
			retries: 12,
			start_period: "10s",
		});
	});

	test("server and worker environments pass both optional test variables", () => {
		for (const service of [server, xWorker, svc("worker-a"), svc("worker-b")]) {
			expect(service.environment.OTTR_TEST_PG_URL).toBe(
				// biome-ignore lint/suspicious/noTemplateCurlyInString: literal compose env default, not a TS template
				"${OTTR_TEST_PG_URL:-}",
			);
			expect(service.environment.OTTR_REQUIRE_PG_TESTS).toBe(
				// biome-ignore lint/suspicious/noTemplateCurlyInString: literal compose env default, not a TS template
				"${OTTR_REQUIRE_PG_TESTS:-}",
			);
		}
		for (const service of [xWorker, svc("worker-a"), svc("worker-b")]) {
			expect(service.environment.OTTR_DATABASE_URL).toBeUndefined();
		}
	});

	test("compose and CI use the exact same PostgreSQL image digest", () => {
		expect(postgresTest.image).toBe(postgresTestImage);
		expect(ciCheck.services["postgres-test"].image).toBe(postgresTestImage);
	});

	test("the host CI job uses a reachable ephemeral service port", () => {
		const service = ciCheck.services["postgres-test"] as Service;
		expect(ciCheck["runs-on"]).toBe("ubuntu-latest");
		expect(ciCheck.container).toBeUndefined();
		expect(service.ports).toEqual([5432]);
		expect(service.env).toEqual({
			POSTGRES_HOST_AUTH_METHOD: "trust",
			POSTGRES_DB: "postgres",
		});
		for (const option of [
			'--health-cmd "pg_isready -U postgres -d postgres"',
			"--health-interval 5s",
			"--health-timeout 5s",
			"--health-retries 12",
			"--tmpfs /var/lib/postgresql",
		]) {
			expect(service.options).toContain(option);
		}
		// Job-level env with the `job` context makes GitHub reject the whole workflow
		// at trigger time (OTTR-937): the URL expression may only live on a step env.
		expect(ciCheck.env).toBeUndefined();
		const steps = ciCheck.steps as Service[];
		const testStep = steps.find(
			(step) => step.run === "bun test --timeout 20000",
		);
		expect(testStep).toBeDefined();
		expect(testStep?.env).toEqual({
			OTTR_TEST_PG_URL:
				// biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression, not a TS template
				"postgres://postgres@127.0.0.1:${{ job.services.postgres-test.ports[5432] }}/postgres",
			OTTR_REQUIRE_PG_TESTS: "1",
		});
		for (const step of steps) {
			if (step === testStep) continue;
			expect(step.env?.OTTR_TEST_PG_URL).toBeUndefined();
			expect(step.env?.OTTR_REQUIRE_PG_TESTS).toBeUndefined();
		}
	});
});

describe("the bundled alate service shape", () => {
	test("the alate service mounts the workspace volume at /workspace", () => {
		// The same named volume the board and the workers mount: install-projects.mjs
		// writes the projects.json files into the shared project checkouts there.
		// Without the mount /workspace does not exist in the container, alate refuses
		// a projectsRoot of /workspace, and the provision prints
		// "install-projects: no --root; project files not provisioned".
		expect(alate.volumes).toContain("workspace:/workspace");
	});

	test("the alate service pins its git config off the shared home", () => {
		// The service mounts the worker-plantable home at /root and holds ALATE_API_KEY,
		// which the board strips from every turn's env (src/runner.ts, src/workers.ts).
		// A planted /root/.gitconfig must never run here: its helpers, insteadOf
		// redirects and protocol allowances would execute in the container with the key.
		expect(alate.environment.GIT_CONFIG_GLOBAL).toBe("/dev/null");
		expect(alate.volumes).toContain("home:/root");
	});

	test("docs/WORKERS.md documents the alate workspace mount and projectsRoot", () => {
		expect(workersDoc).toContain("workspace:/workspace");
		expect(workersDoc).toContain("projectsRoot");
		expect(workersDoc).toContain("pins `GIT_CONFIG_GLOBAL` to `/dev/null`");
	});
});

/** Every string scalar in the parsed compose file, with its YAML path. */
function* scalars(node: unknown, path: string): Generator<[string, string]> {
	if (typeof node === "string") yield [path, node];
	else if (Array.isArray(node))
		for (const [i, v] of node.entries()) yield* scalars(v, `${path}[${i}]`);
	else if (typeof node === "object" && node !== null)
		for (const [k, v] of Object.entries(node))
			yield* scalars(v, `${path}.${k}`);
}

describe("compose interpolation", () => {
	// Compose interpolates every value at parse time: a bare $NAME or ${NAME} that the
	// env file does not set prints "variable is not set" on stderr of every compose
	// call, and the value turns blank. A shell variable in a command block needs $$.
	// Allowed: $$ and ${NAME} with a default, an error text or an alternate value.
	test("every $ is $$ or a ${NAME} with an operator", () => {
		const bad: string[] = [];
		for (const [path, text] of scalars(compose, "")) {
			for (const m of text.matchAll(
				/\$(\$|\{[^}]*\}?|[_A-Za-z][_A-Za-z0-9]*|.?)/g,
			)) {
				const t = m[1] ?? "";
				if (t === "$" || /^\{[_A-Za-z][_A-Za-z0-9]*:?[-?+]/.test(t)) continue;
				bad.push(`${path}: ${m[0]}`);
			}
		}
		expect(bad).toEqual([]);
	});

	test.skipIf(Bun.which("docker") === null)(
		"docker compose config prints no unset-variable warning",
		() => {
			const dir = mkdtempSync(join(tmpdir(), "ottr-compose-env-"));
			try {
				// Only the variables that compose requires (${NAME:?...}); MIRROR_GID is unset.
				const envFile = join(dir, "compose.env");
				writeFileSync(
					envFile,
					"OTTR_OAUTH_DIR=/tmp/oauth\nOTTR_AGENT_DB=/tmp/agent.db\nOTTR_WORKER_TOKEN=t\n",
				);
				const r = Bun.spawnSync(
					[
						"docker",
						"compose",
						"-f",
						Bun.fileURLToPath(composePath),
						"--env-file",
						envFile,
						"config",
						"--quiet",
					],
					{
						env: {
							PATH: process.env.PATH ?? "",
							HOME: process.env.HOME ?? dir,
						},
					},
				);
				expect(r.stderr.toString()).not.toContain("variable is not set");
				expect(r.exitCode).toBe(0);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		},
	);
});
